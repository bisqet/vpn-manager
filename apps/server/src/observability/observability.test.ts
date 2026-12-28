import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import {
  aggregateDistributedProfileTrafficFromProbeSections,
  parseSingboxConnectionsByInboundTag,
  probeDistributedProfileAvailability,
  resolveEnabledDistributedProfileKinds,
} from "./distributedProfileAggregate";
import { appendHourlyTraffic, sumTrafficWindow } from "./hourlyTrafficRing";
import { listXrayInboundTagsFromStatsOutput, parseXrayInboundStatsQueryOutput } from "./xrayInboundStats";
import { recordDistributedProfileObservability, listDistributedProfileMetrics } from "./distributedProfileStore";
import { listChainTunnelSegments, ensureChainSegmentMetricRows } from "./chainSegmentList";
import { resolveChainSegmentProbePort } from "./chainSegmentProbePort";
import { syncChainSegmentTunnelProbes } from "./chainSegmentCollector";
import { recordChainSegmentProbe, listChainSegmentMetricsForChain, rollupChainTunnelHealth } from "./chainSegmentStore";
import { TIER1_REALITY_PORT } from "../relay/xrayTieredBackbone/constants";
import { relayPairConfigSchema } from "../relay/types";
import { generateRelayPairSecrets } from "../relay/keys";

const MASTER = new Uint8Array(32);

async function seedChain(db: Database, hopCount: number): Promise<number> {
  const chainResult = db.query("INSERT INTO chains (name) VALUES ('test-chain')").run();
  const chainId = Number(chainResult.lastInsertRowid);
  for (let i = 0; i < hopCount; i++) {
    const enc = await encryptVpnPassword(MASTER, "pw");
    const profileResult = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      )
      .run(`hop-${i}`, `192.0.2.${10 + i}`, enc.ciphertext, enc.nonce);
    const profileId = Number(profileResult.lastInsertRowid);
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, ?, ?)").run(
      chainId,
      i,
      profileId,
    );
  }
  return chainId;
}

describe("observability aggregates", () => {
  test("listXrayInboundTagsFromStatsOutput includes zero-valued counters", () => {
    const raw = JSON.stringify({
      stat: [{ name: "inbound>>>xhttp-h3-in>>>traffic>>>uplink", value: 0 }],
    });
    expect(listXrayInboundTagsFromStatsOutput(raw).has("xhttp-h3-in")).toBe(true);
    expect(parseXrayInboundStatsQueryOutput(raw).has("xhttp-h3-in")).toBe(false);
  });

  test("probeDistributedProfileAvailability marks xhttp profiles ok when inbound tags are reported", async () => {
    const config = relayPairConfigSchema.parse({
      name: "p",
      entryAddresses: { ipv4: "192.0.2.1" },
      exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const section = JSON.stringify({
      stat: [
        { name: "inbound>>>xhttp-h3-in>>>traffic>>>uplink", value: 0 },
        { name: "inbound>>>xhttp-selfsteal-in>>>traffic>>>uplink", value: 0 },
        { name: "inbound>>>xhttp-reality-in>>>traffic>>>uplink", value: 0 },
      ],
    });
    const probes = probeDistributedProfileAvailability({
      sections: { xray_inbound: section },
      config,
      secrets,
      probedAt: new Date().toISOString(),
    });
    for (const kind of ["xhttpH3", "xhttpSelfsteal", "xhttpReality"] as const) {
      const row = probes.find((p) => p.kind === kind);
      expect(row?.ok).toBe(true);
      expect(row?.error).toBeNull();
    }
  });

  test("parseXrayInboundStatsQueryOutput maps inbound tags", () => {
    const raw = JSON.stringify({
      stat: [
        { name: "inbound>>>xhttp-h3-in>>>traffic>>>uplink", value: 100 },
        { name: "inbound>>>xhttp-h3-in>>>traffic>>>downlink", value: 400 },
        { name: "inbound>>>xhttp-reality-in>>>traffic>>>downlink", value: 50 },
      ],
    });
    const m = parseXrayInboundStatsQueryOutput(raw);
    expect(m.get("xhttp-h3-in")).toEqual({ upload: 100, download: 400 });
    expect(m.get("xhttp-reality-in")?.download).toBe(50);
  });

  test("aggregateDistributedProfileTrafficFromProbeSections splits hy2 and hy2b", async () => {
    const config = relayPairConfigSchema.parse({
      name: "p",
      entryAddresses: { ipv4: "192.0.2.1" },
      exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
    });
    const secrets = await generateRelayPairSecrets();
    secrets.hy2ObfsPasswordB = "backup-obfs-secret-value-12";
    const { traffic } = aggregateDistributedProfileTrafficFromProbeSections({
      sections: {
        hy2_traffic: JSON.stringify({ "tok-a": { tx: 10, rx: 20 } }),
        hy2b_traffic: JSON.stringify({ "tok-a": { tx: 5, rx: 15 } }),
      },
      knownTokens: ["tok-a"],
      config,
      secrets,
      singboxConnSnapshot: new Map(),
    });
    expect(traffic.get("hysteria2")).toEqual({ upload: 10, download: 20 });
    expect(traffic.get("hysteria2b")).toEqual({ upload: 5, download: 15 });
  });

  test("parseSingboxConnectionsByInboundTag splits vision and tcp-reality", () => {
    const body = JSON.stringify({
      connections: [
        {
          metadata: { inbound: "vless-vision-in", user: "u1" },
          upload: 100,
          download: 200,
        },
        {
          metadata: { inbound: "tcp-reality-in", user: "u1" },
          upload: 7,
          download: 8,
        },
      ],
    });
    const m = parseSingboxConnectionsByInboundTag(body);
    expect(m.get("vless-vision-in")?.upload).toBe(100);
    expect(m.get("tcp-reality-in")?.download).toBe(8);
  });

  test("hourly traffic ring rolls 24h and 7d windows", () => {
    const now = Date.parse("2026-01-02T12:30:00.000Z");
    let ring = appendHourlyTraffic([], now, { upload: 100, download: 200 });
    ring = appendHourlyTraffic(ring, now - 2 * 3_600_000, { upload: 50, download: 50 });
    ring = appendHourlyTraffic(ring, now - 200 * 3_600_000, { upload: 999, download: 999 });
    const w24 = sumTrafficWindow(ring, now, 24);
    expect(w24.upload).toBe(150);
    const w7 = sumTrafficWindow(ring, now, 24 * 7);
    expect(w7.upload).toBe(150);
  });
});

describe("observability persistence", () => {
  test("distributed profile metrics accumulate and expose windows", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const enc = await encryptVpnPassword(MASTER, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('e', '192.0.2.1', 22, 'root', ?, ?, 'working'),
              ('x', '192.0.2.2', 22, 'root', ?, ?, 'working')`,
    ).run(enc.ciphertext, enc.nonce, enc.ciphertext, enc.nonce);
    const config = relayPairConfigSchema.parse({
      name: "pair",
      entryAddresses: { ipv4: "192.0.2.1" },
      exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
    });
    const secrets = await generateRelayPairSecrets();
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', 1, 2, ?)`,
    ).run(JSON.stringify(config));
    const enabled = resolveEnabledDistributedProfileKinds(config, secrets);
    const nowMs = Date.now();
    recordDistributedProfileObservability({
      db,
      relayPairId: 1,
      nowMs,
      probedAt: new Date(nowMs).toISOString(),
      traffic: new Map([["hysteria2", { upload: 1000, download: 2000 }]]),
      probes: [{ kind: "hysteria2", ok: true, latencyMs: null, error: null }],
      enabledKinds: enabled,
    });
    const listed = listDistributedProfileMetrics(db, 1, enabled, nowMs);
    const hy2 = listed.find((p) => p.profileKind === "hysteria2");
    expect(hy2?.traffic.uploadAllTime).toBe(1000);
    expect(hy2?.availability.pct24h).toBe(100);
  });

  test("passing distributed profile probe clears stale last_error", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const enc = await encryptVpnPassword(MASTER, "pw");
    db.query(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
       VALUES ('e', '192.0.2.1', 22, 'root', ?, ?, 'working'),
              ('x', '192.0.2.2', 22, 'root', ?, ?, 'working')`,
    ).run(enc.ciphertext, enc.nonce, enc.ciphertext, enc.nonce);
    const config = relayPairConfigSchema.parse({
      name: "pair",
      entryAddresses: { ipv4: "192.0.2.1" },
      exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
    });
    const secrets = await generateRelayPairSecrets();
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', 1, 2, ?)`,
    ).run(JSON.stringify(config));
    const enabled = resolveEnabledDistributedProfileKinds(config, secrets);
    const nowMs = Date.now();
    const probedAt = new Date(nowMs).toISOString();

    recordDistributedProfileObservability({
      db,
      relayPairId: 1,
      nowMs,
      probedAt,
      traffic: new Map(),
      probes: [{ kind: "hysteria2", ok: false, latencyMs: null, error: "stats endpoint closed" }],
      enabledKinds: enabled,
    });
    let lastErr = db
      .query<{ last_error: string | null }, [number, string]>(
        "SELECT last_error FROM relay_distributed_profile_metrics WHERE relay_pair_id = ? AND profile_kind = ?",
      )
      .get(1, "hysteria2");
    expect(lastErr?.last_error).toBe("stats endpoint closed");

    recordDistributedProfileObservability({
      db,
      relayPairId: 1,
      nowMs: nowMs + 1,
      probedAt: new Date(nowMs + 1).toISOString(),
      traffic: new Map(),
      probes: [{ kind: "hysteria2", ok: true, latencyMs: 5, error: null }],
      enabledKinds: enabled,
    });
    lastErr = db
      .query<{ last_error: string | null; last_error_at: string | null }, [number, string]>(
        "SELECT last_error, last_error_at FROM relay_distributed_profile_metrics WHERE relay_pair_id = ? AND profile_kind = ?",
      )
      .get(1, "hysteria2");
    expect(lastErr?.last_error).toBeNull();
    expect(lastErr?.last_error_at).toBeNull();
  });

  test("passing chain segment probe clears stale last_error", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 3);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    ensureChainSegmentMetricRows(db, segments);
    const seg = segments[0]!;
    const probedAt = new Date().toISOString();

    recordChainSegmentProbe({
      db,
      segment: seg,
      probedAt,
      ok: false,
      latencyMs: null,
      error: "connection refused",
    });
    let row = db
      .query<{ last_error: string | null }, [number, number]>(
        "SELECT last_error FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(row?.last_error).toBe("connection refused");

    recordChainSegmentProbe({
      db,
      segment: seg,
      probedAt: new Date().toISOString(),
      ok: true,
      latencyMs: 18,
      error: null,
    });
    row = db
      .query<{ last_error: string | null; last_error_at: string | null }, [number, number]>(
        "SELECT last_error, last_error_at FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(row?.last_error).toBeNull();
    expect(row?.last_error_at).toBeNull();
  });

  test("relay-backed two-hop segment resolves exit backbone probe port", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 2);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    const seg = segments[0]!;
    const backbonePort = 24_812;

    const configJson = JSON.stringify({
      name: "relay",
      entryAddresses: { ipv4: "192.0.2.10" },
      exitAddresses: { ipv4: "192.0.2.11", tlsName: "sub.example.test" },
      allocatedPorts: {
        exit: {
          bb_tier1_reality: { port: backbonePort },
        },
      },
    });
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', ?, ?, ?)`,
    ).run(seg.fromProfileId, seg.toProfileId, configJson);

    ensureChainSegmentMetricRows(db, segments);
    const stored = db
      .query<{ probe_port: number }, [number, number]>(
        "SELECT probe_port FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(stored?.probe_port).toBe(backbonePort);

    const dialedPorts: number[] = [];
    const result = await syncChainSegmentTunnelProbes(db, {
      tcpConnect: async (_host, port) => {
        dialedPorts.push(port);
        return { ok: true, latencyMs: 3 };
      },
    });
    expect(result.probed).toBe(1);
    expect(result.ok).toBe(1);
    expect(dialedPorts).toEqual([backbonePort]);
  });

  test("stale probe_port 443 migrates to backbone port and clears failed samples", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 2);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    const seg = segments[0]!;
    const backbonePort = 25_844;

    db.query(
      `INSERT INTO chain_segment_tunnel_metrics (
         chain_id, segment_index, from_hop_position, to_hop_position,
         from_profile_id, to_profile_id, probe_port, probe_samples_json,
         last_error, last_error_at, last_probe_at
       ) VALUES (?, ?, ?, ?, ?, ?, 443, ?, ?, datetime('now'), datetime('now'))`,
    ).run(
      seg.chainId,
      seg.segmentIndex,
      seg.fromHopPosition,
      seg.toHopPosition,
      seg.fromProfileId,
      seg.toProfileId,
      JSON.stringify([{ at: "2026-01-01T00:00:00.000Z", ok: false, latencyMs: null, error: "TCP fail" }]),
      "TCP 192.0.2.11:443 failed",
    );

    const configJson = JSON.stringify({
      name: "relay",
      entryAddresses: { ipv4: "192.0.2.10" },
      exitAddresses: { ipv4: "192.0.2.11", tlsName: "sub.example.test" },
      allocatedPorts: {
        exit: {
          bb_tier2_xhttp_tls: { port: backbonePort },
        },
      },
    });
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', ?, ?, ?)`,
    ).run(seg.fromProfileId, seg.toProfileId, configJson);

    ensureChainSegmentMetricRows(db, segments);

    const row = db
      .query<
        { probe_port: number; probe_samples_json: string; last_error: string | null },
        [number, number]
      >(
        `SELECT probe_port, probe_samples_json, last_error FROM chain_segment_tunnel_metrics
         WHERE chain_id = ? AND segment_index = ?`,
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(row?.probe_port).toBe(backbonePort);
    expect(row?.probe_samples_json).toBe("[]");
    expect(row?.last_error).toBeNull();

    await syncChainSegmentTunnelProbes(db, {
      tcpConnect: async (_host, port) => {
        expect(port).toBe(backbonePort);
        return { ok: true, latencyMs: 5 };
      },
    });
    const afterProbe = db
      .query<{ probe_samples_json: string }, [number, number]>(
        "SELECT probe_samples_json FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    const samples = JSON.parse(afterProbe?.probe_samples_json ?? "[]") as Array<{ ok: boolean }>;
    expect(samples.some((s) => s.ok)).toBe(true);
  });

  test("ensureChainSegmentMetricRows preserves probe samples when probe_port unchanged", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 2);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    const seg = segments[0]!;

    const configJson = JSON.stringify({
      name: "relay",
      entryAddresses: { ipv4: "192.0.2.10" },
      exitAddresses: { ipv4: "192.0.2.11", tlsName: "sub.example.test" },
      allocatedPorts: {
        exit: {
          bb_tier1_reality: { port: 24_900 },
        },
      },
    });
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', ?, ?, ?)`,
    ).run(seg.fromProfileId, seg.toProfileId, configJson);

    ensureChainSegmentMetricRows(db, segments);
    recordChainSegmentProbe({
      db,
      segment: seg,
      probedAt: new Date().toISOString(),
      ok: true,
      latencyMs: 9,
      error: null,
    });
    const before = db
      .query<{ probe_samples_json: string }, [number, number]>(
        "SELECT probe_samples_json FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(before?.probe_samples_json).not.toBe("[]");

    ensureChainSegmentMetricRows(db, segments);

    const after = db
      .query<{ probe_samples_json: string }, [number, number]>(
        "SELECT probe_samples_json FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(after?.probe_samples_json).toBe(before?.probe_samples_json);
  });

  test("legacy relay pair without allocatedPorts uses tier-1 reality default port", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 2);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    const seg = segments[0]!;

    const config = relayPairConfigSchema.parse({
      name: "relay",
      entryAddresses: { ipv4: "192.0.2.10" },
      exitAddresses: { ipv4: "192.0.2.11", tlsName: "sub.example.test" },
    });
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json) VALUES ('p', ?, ?, ?)`,
    ).run(seg.fromProfileId, seg.toProfileId, JSON.stringify(config));

    expect(resolveChainSegmentProbePort(db, seg)).toBe(TIER1_REALITY_PORT);
    ensureChainSegmentMetricRows(db, segments);
    const stored = db
      .query<{ probe_port: number }, [number, number]>(
        "SELECT probe_port FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(seg.chainId, seg.segmentIndex);
    expect(stored?.probe_port).toBe(TIER1_REALITY_PORT);
  });

  test("generic multi-hop segment without relay pair keeps probe_port 443", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 3);
    const segments = listChainTunnelSegments(db).filter((s) => s.chainId === chainId);
    const secondSegment = segments.find((s) => s.segmentIndex === 1);
    expect(secondSegment).toBeDefined();

    expect(resolveChainSegmentProbePort(db, secondSegment!)).toBe(443);
    ensureChainSegmentMetricRows(db, segments);
    const stored = db
      .query<{ probe_port: number }, [number, number]>(
        "SELECT probe_port FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?",
      )
      .get(secondSegment!.chainId, secondSegment!.segmentIndex);
    expect(stored?.probe_port).toBe(443);
  });

  test("multi-hop chain (>2) yields independent segment rows and rollup", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = await seedChain(db, 4);
    const segments = listChainTunnelSegments(db);
    expect(segments.filter((s) => s.chainId === chainId)).toHaveLength(3);
    ensureChainSegmentMetricRows(db, segments);

    const chainSegs = segments.filter((s) => s.chainId === chainId);
    for (const seg of chainSegs) {
      recordChainSegmentProbe({
        db,
        segment: seg,
        probedAt: new Date().toISOString(),
        ok: seg.segmentIndex < 2,
        latencyMs: 42,
        error: seg.segmentIndex >= 2 ? "TCP failed" : null,
      });
    }

    const metrics = listChainSegmentMetricsForChain(db, chainId, segments, Date.now());
    expect(metrics).toHaveLength(3);
    expect(metrics[2]?.availability.pct24h).toBe(0);
    const rollup = rollupChainTunnelHealth(metrics);
    expect(rollup.segmentCount).toBe(3);
    expect(rollup.unhealthySegments).toBeGreaterThan(0);
  });
});

describe("distributed profile availability probes", () => {
  test("probeDistributedProfileAvailability marks empty sections as failed", async () => {
    const config = relayPairConfigSchema.parse({
      name: "p",
      entryAddresses: { ipv4: "192.0.2.1" },
      exitAddresses: { ipv4: "192.0.2.2", tlsName: "sub.example.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const probes = probeDistributedProfileAvailability({
      sections: {},
      config,
      secrets,
      probedAt: new Date().toISOString(),
    });
    const hy2 = probes.find((p) => p.kind === "hysteria2");
    expect(hy2?.ok).toBe(false);
    expect(hy2?.error).toBe("empty_probe");
  });
});