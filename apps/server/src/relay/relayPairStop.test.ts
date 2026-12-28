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
import { resolveRelayStopCandidateUnits } from "./relayPairOwnedUnits";
import { stopRelayPair, startRelayPair } from "./relayPairStopStart";
import * as relayApplyModule from "./relayApply";
import type { SshExecFn } from "../vpn/sshExec";
import { renderCdnQuotaGuardScript } from "./cdnFallback/render";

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
    const { config, secrets } = await seedLegacyAppliedPair(db);
    const units = resolveRelayStopCandidateUnits({
      pairId: 1,
      entryProfileId: 1,
      exitProfileId: 2,
      config,
      secrets,
      preserveSharedBackbone: false,
      stopCdnService: true,
    });
    const parts = partitionUnitsForStop(units.entry);
    expect(parts.timersAndWatchdogs.some((u) => u.endsWith(".timer"))).toBe(true);
    const stopScript = buildStopEntryScript(units.entry);
    const recordScript = buildRecordUnitStatesScript(units.entry);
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

  test("stop persists snapshot then start clears and forces apply", async () => {
    const db = new Database(":memory:");
    await seedLegacyAppliedPair(db);
    const { sshExec, calls } = createRecordingSsh();
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    const row = db.query<{ stopped_at: string | null; stopped_units_json: string | null }, [number]>(
      "SELECT stopped_at, stopped_units_json FROM relay_pairs WHERE id = ?",
    ).get(1);
    expect(row?.stopped_at).not.toBeNull();
    expect(row?.stopped_units_json).toContain("vpn-relay.service");
    expect(calls.some((c) => c.script.includes("disable --now"))).toBe(true);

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

  test("parseRecordedUnitStates round-trip shape", () => {
    const parsed = parseRecordedUnitStates("vpn-relay.service|1|0\n");
    expect(parsed).toEqual([{ unit: "vpn-relay.service", enabled: true, active: false }]);
    const startScript = buildStartSideScript(parsed);
    expect(startScript).toContain("vpn-relay.service");
    const r = spawnSync("bash", ["-n"], { input: startScript, encoding: "utf8" });
    expect(r.status).toBe(0);
  });
});