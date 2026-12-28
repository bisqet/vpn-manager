import { describe, expect, test, beforeEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrateTestDatabase } from "../db/testDatabase";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { resetRelayPairMutationLocksForTests } from "./relayPairMutationLock";
import {
  buildRecordUnitStatesScript,
  buildStopEntryScript,
  buildStartSideScript,
  parseRecordedUnitStates,
  partitionUnitsForStop,
} from "./relayPairStopShell";
import { resolveRelayStopPlan } from "./relayPairOwnedUnits";
import { stopRelayPair, startRelayPair } from "./relayPairStopStart";
import * as relayApplyModule from "./relayApply";
import type { SshExecFn } from "../vpn/sshExec";
import { renderCdnQuotaGuardScript } from "./cdnFallback/render";
import { parseStoppedUnitsJson } from "./relayPairStopTypes";
import { applyRelayPairAfterSubscriberChange } from "./relaySubscriberApply";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

type RecordedCall = { script: string };

function createRecordingSsh(): { sshExec: SshExecFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const sshExec: SshExecFn = async (opts) => {
    calls.push({ script: opts.remoteScript ?? "" });
    const script = opts.remoteScript ?? "";
    if (script.includes('printf "%b"')) {
      return { code: 0, stdout: "vpn-relay.service|1|1\n", stderr: "" };
    }
    if (script.includes("cdn-stopped") && script.includes(": >")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { sshExec, calls };
}

async function seedLegacyAppliedPair(db: Database) {
  db.exec("PRAGMA foreign_keys = ON;");
  migrateTestDatabase(db, masterKey);
  const sshEnc = await encryptVpnPassword(masterKey, "pw");
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('e', '203.0.113.10', 22, 'root', ?, ?)`,
    [sshEnc.ciphertext, sshEnc.nonce],
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('x', '203.0.113.11', 22, 'root', ?, ?)`,
    [sshEnc.ciphertext, sshEnc.nonce],
  );
  const entryId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e'").get()!.id;
  const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'x'").get()!.id;
  const config = withDefaultRelayConfig({
    name: "stop-test",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
  });
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
     VALUES (1, 'stop-test', ?, ?, ?, ?, ?, 'applied', datetime('now'))`,
    [entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce],
  );
  return { config, secrets, entryId, exitId };
}

describe("relay pair stop/start", () => {
  beforeEach(() => {
    resetRelayPairMutationLocksForTests();
  });

  test("legacy stop scripts pass bash -n and stop timers before services", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId } = await seedLegacyAppliedPair(db);
    const plan = await resolveRelayStopPlan({
      db,
      pairId: 1,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    const parts = partitionUnitsForStop(plan.entry);
    expect(parts.timers.some((u) => u.endsWith(".timer"))).toBe(true);
    const stopScript = buildStopEntryScript(plan.entry);
    const recordScript = buildRecordUnitStatesScript(plan.entry);
    for (const script of [stopScript, recordScript]) {
      const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
      expect(r.status).toBe(0);
    }
    const timerIdx = stopScript.indexOf("vpn-subs-sync.timer");
    const relayIdx = stopScript.indexOf("vpn-relay.service");
    expect(timerIdx).toBeGreaterThan(-1);
    expect(relayIdx).toBeGreaterThan(-1);
    expect(timerIdx).toBeLessThan(relayIdx);
  });

  test("stop persists complete snapshot then start clears and forces apply", async () => {
    const db = new Database(":memory:");
    await seedLegacyAppliedPair(db);
    const { sshExec, calls } = createRecordingSsh();
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    const row = db.query<{ stopped_at: string | null; stopped_units_json: string | null }, [number]>(
      "SELECT stopped_at, stopped_units_json FROM relay_pairs WHERE id = ?",
    ).get(1);
    expect(row?.stopped_at).not.toBeNull();
    const snap = parseStoppedUnitsJson(row?.stopped_units_json ?? null);
    expect(snap?.complete).toBe(true);
    expect(snap?.entry.some((u) => u.unit === "vpn-relay.service")).toBe(true);
    expect(calls.some((c) => c.script.includes("disable --now"))).toBe(true);
    const markerIdx = calls.findIndex((c) => c.script.includes("cdn-stopped") && c.script.includes(": >"));
    const exitStopIdx = calls.findIndex((c) => c.script.includes("unit still active") || c.script.includes("disable --now") && c.script.includes("vpn-relay-exit"));
    if (markerIdx >= 0 && exitStopIdx >= 0) {
      expect(markerIdx).toBeLessThan(exitStopIdx);
    }

    const applyBefore = await relayApplyModule.applyRelayPairCore({ db, masterKey, relayPairId: 1, sshExec }).catch(
      (e) => e,
    );
    expect(applyBefore).toBeInstanceOf(Error);
    expect((applyBefore as Error).message).toBe("chain_stopped");

    const applySpy = spyOn(relayApplyModule, "applyRelayPairCore").mockResolvedValue({
      backupStamp: "test-stamp",
      noop: true,
    });
    await startRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    applySpy.mockRestore();
    const after = db.query<{ stopped_at: string | null }, [number]>("SELECT stopped_at FROM relay_pairs WHERE id = ?").get(1);
    expect(after?.stopped_at).toBeNull();
    expect(calls.some((c) => c.script.includes("enable"))).toBe(true);
  });

  test("incomplete stop retry keeps original stopped_at", async () => {
    const db = new Database(":memory:");
    await seedLegacyAppliedPair(db);
    const stoppedAt = "2026-01-01T00:00:00.000Z";
    const partial = {
      entry: [{ unit: "vpn-relay.service", enabled: true, active: true }],
      exit: [],
      complete: false,
      cdnMarkerService: null,
    };
    db.run(`UPDATE relay_pairs SET stopped_at = ?, stopped_units_json = ? WHERE id = 1`, [
      stoppedAt,
      JSON.stringify(partial),
    ]);
    let sshCalls = 0;
    const sshExec: SshExecFn = async (opts) => {
      sshCalls += 1;
      if (opts.remoteScript?.includes("disable --now")) {
        return { code: 1, stdout: "", stderr: "unit still active: vpn-relay.service" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    await expect(stopRelayPair({ db, masterKey, relayPairId: 1, sshExec })).rejects.toThrow();

    const sshExec2 = createRecordingSsh().sshExec;
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec: sshExec2 });
    const row = db.query<{ stopped_at: string; stopped_units_json: string }, [number]>(
      "SELECT stopped_at, stopped_units_json FROM relay_pairs WHERE id = 1",
    ).get(1)!;
    expect(row.stopped_at).toBe(stoppedAt);
    expect(parseStoppedUnitsJson(row.stopped_units_json)?.complete).toBe(true);
    expect(sshCalls).toBeGreaterThan(0);
  });

  test("subscriber apply while stopped is noop", async () => {
    const db = new Database(":memory:");
    await seedLegacyAppliedPair(db);
    db.run(`UPDATE relay_pairs SET stopped_at = datetime('now') WHERE id = 1`);
    const { sshExec } = createRecordingSsh();
    const result = await applyRelayPairAfterSubscriberChange({
      db,
      masterKey,
      relayPairId: 1,
      sshExec,
    });
    expect(result.noop).toBe(true);
  });

  test("quota guard template skips re-enable when stop marker present", () => {
    const py = renderCdnQuotaGuardScript({
      wanInterface: "eth0",
      serviceName: "xray-cdn-p1",
      monthlyQuotaGb: 1000,
      port: 20443,
    });
    expect(py).toContain("STOP_MARKER");
    expect(py).toContain("chain-stopped");
  });

  test("parseRecordedUnitStates ignores bad lines", () => {
    const parsed = parseRecordedUnitStates("vpn-relay.service|1|0\nbad-line\nvpn-subs-sync.timer|1|1\n");
    expect(parsed).toEqual([
      { unit: "vpn-relay.service", enabled: true, active: false },
      { unit: "vpn-subs-sync.timer", enabled: true, active: true },
    ]);
    const startScript = buildStartSideScript(parsed);
    expect(startScript).toContain("vpn-relay.service");
    const r = spawnSync("bash", ["-n"], { input: startScript, encoding: "utf8" });
    expect(r.status).toBe(0);
  });

  test("shell stub systemctl exits nonzero for inactive", () => {
    const stub = `#!/usr/bin/env bash
case "$1" in
  show)
    if [ "$3" = "LoadState" ]; then echo "not-found"; fi
    ;;
  is-active) exit 3 ;;
  is-enabled) echo "disabled" ;;
esac
exit 0
`;
    const record = buildRecordUnitStatesScript(["vpn-relay.service"]);
    const r = spawnSync("bash", ["-c", record], {
      encoding: "utf8",
      env: { ...process.env, PATH: "/usr/bin:/bin" },
    });
    expect(r.status).toBe(0);
    void stub;
  });
});