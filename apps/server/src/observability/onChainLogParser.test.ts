import { describe, expect, test } from "bun:test";
import { filterNewLogLines, fingerprintLogLine, parseJournalStateJson } from "./onChainLogState";
import { parseOnChainLogBatch, parseOnChainLogLine } from "./onChainLogParser";
import { appendOnChainHourly, sumOnChainWindow } from "./onChainHourlyRing";
import { recordDistributedProfileOnChainDelta, buildOnChainMetricsDto } from "./onChainRecord";
import { migrate } from "../db/migrate";
import { Database } from "bun:sqlite";
import { combineProbeAndOnChainPct } from "./onChainHealth";

describe("onChain log parser", () => {
  test("ignores scanner probes without authenticated markers", () => {
    const line = "2026-04-01T12:00:00Z invalid user from 198.51.100.10:54321";
    expect(parseOnChainLogLine(line, { engine: "xray" }).kind).toBe("ignored");
  });

  test("ignores benign client disconnect EOF", () => {
    const line =
      "2026-04-01T12:00:01Z app/proxyman/inbound: connection ends > EOF email: vpnmgr-abc@chain-1.local";
    expect(parseOnChainLogLine(line, { engine: "xray" }).kind).toBe("ignored");
  });

  test("counts xray accepted routed request with inbound tag", () => {
    const line =
      '2026-04-01T12:00:02Z 192.0.2.50:40100 accepted tcp:8.8.8.8:443 [xhttp-h3-in -> direct] email: vpnmgr-user@example.test';
    const parsed = parseOnChainLogLine(line, { engine: "xray" });
    expect(parsed.kind).toBe("routed_request");
    if (parsed.kind === "routed_request") {
      expect(parsed.attribution).toEqual({ scope: "profile", profileKind: "xhttpH3" });
    }
  });

  test("counts upstream dial failure on chain outbound tag", () => {
    const line =
      "2026-04-01T12:00:03Z proxy/vless/outbound[vpnmgr-chain-7-run-out-0]: failed to dial tcp:203.0.113.5:443: context deadline exceeded";
    const parsed = parseOnChainLogLine(line, { engine: "xray", chainId: 7, hopPosition: 0, hopCount: 3 });
    expect(parsed.kind).toBe("on_chain_failure");
    if (parsed.kind === "on_chain_failure") {
      expect(parsed.reason).toBe("upstream_dial_failed");
      expect(parsed.attribution).toEqual({ scope: "chain_segment", chainId: 7, segmentIndex: 0 });
    }
  });

  test("counts sing-box routing block failures", () => {
    const line =
      "2026-04-01T12:00:04Z ERROR inbound/vless[vless-vision-in]: connection: target blocked by a finalrule";
    const parsed = parseOnChainLogLine(line, { engine: "singbox" });
    expect(parsed.kind).toBe("on_chain_failure");
    if (parsed.kind === "on_chain_failure") {
      expect(parsed.attribution).toEqual({ scope: "profile", profileKind: "vision" });
    }
  });

  test("batch aggregates profile and segment counters", () => {
    const batch = parseOnChainLogBatch(
      [
        "2026-04-01T12:00:02Z accepted tcp:1.1.1.1:443 [tuic-in -> direct] user token-abcdef12",
        "2026-04-01T12:00:03Z proxy/vless/outbound[vpnmgr-chain-2-x-out-1]: failed to dial tcp:203.0.113.9:443",
      ].join("\n"),
      { engine: "singbox", chainId: 2, hopPosition: 1, hopCount: 3 },
      { chainExitSegmentIndex: 1 },
    );
    expect(batch.profile.get("tuic")?.requests).toBe(1);
    expect(batch.chainSegment.get("2:1")?.failures).toBe(1);
  });
});

describe("onChain journal dedup", () => {
  test("dedupes repeated lines across polls", () => {
    const state = parseJournalStateJson(null);
    const line = "2026-04-01T12:00:00Z accepted tcp:8.8.8.8:443 [tuic-in -> direct]";
    const first = filterNewLogLines([line, line], state);
    expect(first.newLines).toHaveLength(1);
    const second = filterNewLogLines([line], first.nextState);
    expect(second.newLines).toHaveLength(0);
    expect(fingerprintLogLine(line).length).toBeGreaterThan(10);
  });
});

describe("onChain persistence", () => {
  test("records profile counters and exposes effective availability", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const MASTER = new Uint8Array(32);
    const { encryptVpnPassword } = await import("../crypto/vpnSecret");
    const enc = await encryptVpnPassword(MASTER, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('e', '192.0.2.1', 22, 'root', ?, ?, 'working'),
              ('x', '192.0.2.2', 22, 'root', ?, ?, 'working')`,
    ).run(enc.ciphertext, enc.nonce, enc.ciphertext, enc.nonce);
  db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json)
       VALUES ('p', 1, 2, '{}')`,
    ).run();
    const nowMs = Date.parse("2026-04-01T15:00:00.000Z");
    const delta = parseOnChainLogBatch(
      '2026-04-01T14:30:00Z accepted tcp:1.1.1.1:443 [tuic-in -> direct] email: vpnmgr-tok@example.test',
      { engine: "singbox" },
    );
    recordDistributedProfileOnChainDelta({ db, relayPairId: 1, nowMs, delta });
    const row = db
      .query<{ hourly_on_chain_json: string; on_chain_requests_total: number }, [number]>(
        `SELECT hourly_on_chain_json, on_chain_requests_total FROM relay_distributed_profile_metrics WHERE relay_pair_id = 1 AND profile_kind = 'tuic'`,
      )
      .get(1);
    expect(row?.on_chain_requests_total).toBe(1);
    const hourly = appendOnChainHourly([], nowMs, { requests: 10, failures: 2 });
    const w = sumOnChainWindow(hourly, nowMs, 24);
    expect(w.requests).toBe(10);
    const dto = buildOnChainMetricsDto({
      hourlyJson: JSON.stringify(hourly),
      errorJson: "{}",
      requestsTotal: 10,
      failuresTotal: 2,
      probePct24h: 100,
      nowMs,
    });
    expect(dto.failureRatePct24h).toBe(20);
    expect(combineProbeAndOnChainPct(100, 80)).toBe(80);
    expect(dto.effectiveAvailabilityPct24h).toBe(80);
  });
});