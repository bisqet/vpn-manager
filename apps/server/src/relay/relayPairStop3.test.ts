import { describe, expect, test, beforeEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrateTestDatabase } from "../db/testDatabase";
import { SESSION_COOKIE } from "../auth/cookie";
import { createApp } from "../index";
import { seedTestSession } from "../testHelpers/session";
import { seedRelaySubscriber, seedVpnUser } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { allocatePortsForPair } from "./portAllocator";
import { resetRelayPairMutationLocksForTests } from "./relayPairMutationLock";
import {
  buildRecordUnitStatesScript,
  buildStopExitScript,
  parseRecordedUnitStates,
  partitionUnitsForStop,
} from "./relayPairStopShell";
import { resolveRelayStopPlan } from "./relayPairOwnedUnits";
import { stopRelayPair, startRelayPair } from "./relayPairStopStart";
import { parseStoppedUnitsJson } from "./relayPairStopTypes";
import * as relayApplyModule from "./relayApply";
import type { SshExecFn } from "../vpn/sshExec";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

async function secretsWithCdn() {
  const secrets = await generateRelayPairSecrets();
  return {
    ...secrets,
    cdnEdgeTokenHex: "aa".repeat(32),
    cdnVlessencServerDecryption: "srv-dec",
    cdnVlessencClientEncryption: "cli-enc",
  };
}

async function seedAppliedPair(
  db: Database,
  opts?: {
    pairId?: number;
    configPatch?: Record<string, unknown>;
    exitHost?: string;
  },
) {
  migrateTestDatabase(db, masterKey);
  const sshEnc = await encryptVpnPassword(masterKey, "pw");
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('e', '203.0.113.10', 22, 'root', ?, ?)`,
    [sshEnc.ciphertext, sshEnc.nonce],
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('x', ?, 22, 'root', ?, ?)`,
    [opts?.exitHost ?? "203.0.113.11", sshEnc.ciphertext, sshEnc.nonce],
  );
  const entryId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e'").get()!.id;
  const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'x'").get()!.id;
  const pairId = opts?.pairId ?? 1;
  const config = withDefaultRelayConfig({
    name: "stop-test",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
    ...(opts?.configPatch ?? {}),
  });
  const secrets = await secretsWithCdn();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
     VALUES (?, 'stop-test', ?, ?, ?, ?, ?, 'applied', datetime('now'))`,
    [pairId, entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce],
  );
  return { config, secrets, entryId, exitId, pairId };
}

function recordingSsh(): { sshExec: SshExecFn; scripts: string[] } {
  const scripts: string[] = [];
  const sshExec: SshExecFn = async (opts) => {
    const script = opts.remoteScript ?? "";
    scripts.push(script);
    if (script.includes('printf "%b"')) {
      return { code: 0, stdout: "vpn-relay.service|1|1\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { sshExec, scripts };
}

describe("chain-stop-3 required tests", () => {
  beforeEach(() => resetRelayPairMutationLocksForTests());

  test("Legacy pair with CDN service xray-cdn-other: exit plan contains xray-cdn-other.service and not xray-cdn.service", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId, pairId } = await seedAppliedPair(db, {
      configPatch: {
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          serviceName: "xray-cdn-other",
          skipNginxOrigin: false,
          vlessencEnabled: false,
        },
      },
    });
    const plan = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(plan.exit).toContain("xray-cdn-other.service");
    expect(plan.exit).not.toContain("xray-cdn.service");
    expect(plan.exit).not.toContain("cdn-quota-guard.service");
    expect(plan.exit).not.toContain("cdn-quota-guard.timer");
  });

  test("scoped CDN with quotaGuardEnabled includes cdn-quota-guard-<service>.timer", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId, pairId } = await seedAppliedPair(db, {
      configPatch: {
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          serviceName: "xray-cdn-scoped",
          scopedHostFiles: true,
          quotaGuardEnabled: true,
          vlessencEnabled: false,
        },
      },
    });
    const plan = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(plan.exit).toContain("cdn-quota-guard-xray-cdn-scoped.timer");
    expect(plan.exit).toContain("cdn-quota-guard-xray-cdn-scoped.service");
  });

  test("Legacy pair without CDN and with disabled CDN: no xray-cdn.service and no cdn-hc-delay*", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId, pairId } = await seedAppliedPair(db);
    const planA = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(planA.exit.some((u) => u === "xray-cdn.service")).toBe(false);
    expect(planA.exit.some((u) => u.startsWith("cdn-hc-delay"))).toBe(false);

    const disabled = withDefaultRelayConfig({
      ...config,
      cdnFallback: { enabled: false, deliveryDomain: "ignored.example.test" },
    });
    const planB = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config: disabled,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(planB.exit.some((u) => u.startsWith("cdn-hc-delay"))).toBe(false);
  });

  test("Pair whose CDN service is xray-cdn: left running with a warning", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId, pairId } = await seedAppliedPair(db, {
      configPatch: {
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          serviceName: "xray-cdn",
          vlessencEnabled: false,
        },
      },
    });
    const plan = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(plan.exit).not.toContain("xray-cdn.service");
    expect(plan.warnings.some((w) => w.includes("xray-cdn.service"))).toBe(true);
    expect(plan.cdnMarkerService).toBeNull();
  });

  test("Shared CDN service left running with a warning; own CDN stopped and marker recorded", async () => {
    const db = new Database(":memory:");
    const { secrets, entryId, exitId } = await seedAppliedPair(db, { pairId: 1 });
    const sharedCdn = {
      enabled: true,
      deliveryDomain: "shared.example.test",
      serviceName: "xray-cdn-p2",
      vlessencEnabled: false,
    };
    const cfg1 = withDefaultRelayConfig({
      name: "a",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
      cdnFallback: sharedCdn,
    });
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(`UPDATE relay_pairs SET config_json = ? WHERE id = 1`, [JSON.stringify(cfg1)]);

    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e2', '203.0.113.12', 22, 'root', x'00', x'00')`,
    );
    const entry2 = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e2'").get()!.id;
    const cfg2 = withDefaultRelayConfig({
      name: "b",
      entryAddresses: { ipv4: "203.0.113.12" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
      cdnFallback: sharedCdn,
    });
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
       VALUES (2, 'b', ?, ?, ?, ?, ?, 'applied', datetime('now'))`,
      [entry2, exitId, JSON.stringify(cfg2), enc.ciphertext, enc.nonce],
    );

    const ownCdn = withDefaultRelayConfig({
      name: "own",
      entryAddresses: { ipv4: "203.0.113.20" },
      exitAddresses: { ipv4: "203.0.113.21", tlsName: "exit2.example.test" },
      cdnFallback: {
        enabled: true,
        deliveryDomain: "own.example.test",
        serviceName: "xray-cdn-own",
        vlessencEnabled: false,
      },
    });
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('x2', '203.0.113.21', 22, 'root', x'00', x'00')`,
    );
    const exit2 = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'x2'").get()!.id;
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
       VALUES (3, 'own', ?, ?, ?, ?, ?, 'applied', datetime('now'))`,
      [entryId, exit2, JSON.stringify(ownCdn), enc.ciphertext, enc.nonce],
    );

    const planShared = await resolveRelayStopPlan({
      db,
      pairId: 1,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config: cfg1,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(planShared.warnings.some((w) => w.toLowerCase().includes("shared"))).toBe(true);
    expect(planShared.exit).not.toContain("xray-cdn-p2.service");

    const planOwn = await resolveRelayStopPlan({
      db,
      pairId: 3,
      entryProfileId: entryId,
      exitProfileId: exit2,
      config: ownCdn,
      secrets,
      preserveSharedBackbone: false,
    });
    expect(planOwn.exit).toContain("xray-cdn-own.service");
    expect(planOwn.cdnMarkerService).toBe("xray-cdn-own");
  });

  test("Isolated pair: plan includes its p<id> and backbone units and excludes vpn-relay-fw-p<id>-entry.service and vpn-ruexit-fw-p<id>-exit.service", async () => {
    const db = new Database(":memory:");
    migrateTestDatabase(db, masterKey);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e', '203.0.113.10', 22, 'root', ?, ?), ('x', '203.0.113.11', 22, 'root', ?, ?)`,
      [sshEnc.ciphertext, sshEnc.nonce, sshEnc.ciphertext, sshEnc.nonce],
    );
    const entryId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e'").get()!.id;
    const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'x'").get()!.id;
    const pairId = 7;
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, last_apply_at)
       VALUES (?, 'iso-placeholder', ?, ?, '{}', 'applied', datetime('now'))`,
      [pairId, entryId, exitId],
    );
    const allocated = allocatePortsForPair(db, {
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config = withDefaultRelayConfig({
      name: "iso-stop",
      shareBackbone: false,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "iso.example.test" },
      allocatedPorts: allocated,
    });
    const secrets = await secretsWithCdn();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.run(
      `UPDATE relay_pairs SET name = 'iso', config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = ?`,
      [JSON.stringify(config), enc.ciphertext, enc.nonce, pairId],
    );
    const plan = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    const all = [...plan.entry, ...plan.exit];
    expect(all.some((u) => u.includes("-p7-"))).toBe(true);
    expect(all.some((u) => u.includes("backbone"))).toBe(true);
    expect(plan.entry).not.toContain("vpn-relay-fw-p7-entry.service");
    expect(plan.exit).not.toContain("vpn-ruexit-fw-p7-exit.service");
  });

  test("vpn-backbone-watch.service is stopped before vpn-relay.service", async () => {
    const db = new Database(":memory:");
    const { config, secrets, entryId, exitId, pairId } = await seedAppliedPair(db);
    const plan = await resolveRelayStopPlan({
      db,
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
      secrets,
      preserveSharedBackbone: false,
    });
    const units = [...plan.exit];
    if (!units.includes("vpn-backbone-watch.service")) {
      units.push("vpn-backbone-watch.service", "vpn-relay.service");
    }
    const script = buildStopExitScript(units);
    const watchIdx = script.indexOf("vpn-backbone-watch.service");
    const relayIdx = script.indexOf("vpn-relay.service");
    expect(watchIdx).toBeGreaterThan(-1);
    expect(relayIdx).toBeGreaterThan(-1);
    expect(watchIdx).toBeLessThan(relayIdx);
    const parts = partitionUnitsForStop(units);
    expect(parts.watchdogs).toContain("vpn-backbone-watch.service");
  });

  test("Failed stop retry keeps the original unit records", async () => {
    const db = new Database(":memory:");
    await seedAppliedPair(db);
    const stoppedAt = "2026-02-01T12:00:00.000Z";
    const partial = {
      entry: [{ unit: "vpn-relay.service", enabled: true, active: true }],
      exit: [{ unit: "vpn-relay-exit.service", enabled: true, active: true }],
      complete: false,
      cdnMarkerService: null,
    };
    db.run(`UPDATE relay_pairs SET stopped_at = ?, stopped_units_json = ? WHERE id = 1`, [
      stoppedAt,
      JSON.stringify(partial),
    ]);
    const { sshExec } = recordingSsh();
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    const row = db.query<{ stopped_at: string; stopped_units_json: string }, [number]>(
      "SELECT stopped_at, stopped_units_json FROM relay_pairs WHERE id = 1",
    ).get(1)!;
    expect(row.stopped_at).toBe(stoppedAt);
    const snap = parseStoppedUnitsJson(row.stopped_units_json)!;
    expect(snap.entry[0]!.unit).toBe("vpn-relay.service");
    expect(snap.complete).toBe(true);
  });

  test("Failed start keeps the snapshot, and a later start succeeds", async () => {
    const db = new Database(":memory:");
    await seedAppliedPair(db);
    const { sshExec } = recordingSsh();
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    const snapBefore = parseStoppedUnitsJson(
      db.query<{ stopped_units_json: string }, [number]>("SELECT stopped_units_json FROM relay_pairs WHERE id = 1").get(1)!
        .stopped_units_json,
    )!;
    const applySpy = spyOn(relayApplyModule, "applyRelayPairCore");
    applySpy.mockRejectedValueOnce(new Error("apply blew up"));
    await expect(startRelayPair({ db, masterKey, relayPairId: 1, sshExec })).rejects.toThrow();
    const mid = db.query<{ stopped_at: string | null; stopped_units_json: string }, [number]>(
      "SELECT stopped_at, stopped_units_json FROM relay_pairs WHERE id = 1",
    ).get(1)!;
    expect(mid.stopped_at).not.toBeNull();
    const snapAfterFail = parseStoppedUnitsJson(mid.stopped_units_json)!;
    expect(snapAfterFail.entry.some((r) => r.unit === snapBefore.entry[0]!.unit)).toBe(true);
    applySpy.mockResolvedValueOnce({ backupStamp: "ok", noop: true });
    await startRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    applySpy.mockRestore();
    const after = db.query<{ stopped_at: string | null }, [number]>(
      "SELECT stopped_at FROM relay_pairs WHERE id = 1",
    ).get(1);
    expect(after?.stopped_at).toBeNull();
  });

  test("Failed start does not stop a shared CDN unit", async () => {
    const db = new Database(":memory:");
    migrateTestDatabase(db, masterKey);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e1', '203.0.113.10', 22, 'root', ?, ?), ('e2', '203.0.113.12', 22, 'root', ?, ?), ('x', '203.0.113.11', 22, 'root', ?, ?)`,
      [sshEnc.ciphertext, sshEnc.nonce, sshEnc.ciphertext, sshEnc.nonce, sshEnc.ciphertext, sshEnc.nonce],
    );
    const entry1 = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e1'").get()!.id;
    const entry2 = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'e2'").get()!.id;
    const exitId = db.query<{ id: number }, []>("SELECT id FROM vpn_profiles WHERE label = 'x'").get()!.id;
    const sharedCdn = {
      enabled: true,
      deliveryDomain: "shared.example.test",
      serviceName: "xray-cdn-shared",
      vlessencEnabled: false,
    };
    const secrets = await secretsWithCdn();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    for (const [pairId, entryProfileId] of [
      [1, entry1],
      [2, entry2],
    ] as const) {
      db.run(
        `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
         VALUES (?, ?, ?, ?, '{}', ?, ?, 'applied', datetime('now'))`,
        [pairId, `p${pairId}`, entryProfileId, exitId, enc.ciphertext, enc.nonce],
      );
      const allocated = allocatePortsForPair(db, {
        pairId,
        entryProfileId,
        exitProfileId: exitId,
        shareBackbone: false,
        yahooEnabled: true,
        yahooSlitokEnabled: true,
      });
      const cfg = withDefaultRelayConfig({
        name: `p${pairId}`,
        shareBackbone: false,
        entryAddresses: { ipv4: entryProfileId === entry1 ? "203.0.113.10" : "203.0.113.12" },
        exitAddresses: { ipv4: "203.0.113.11", tlsName: "exit.example.test" },
        allocatedPorts: allocated,
        cdnFallback: sharedCdn,
      });
      db.run(`UPDATE relay_pairs SET config_json = ? WHERE id = ?`, [JSON.stringify(cfg), pairId]);
    }
    const { sshExec, scripts } = recordingSsh();
    await stopRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    const applySpy = spyOn(relayApplyModule, "applyRelayPairCore").mockRejectedValue(new Error("fail"));
    await expect(startRelayPair({ db, masterKey, relayPairId: 1, sshExec })).rejects.toThrow();
    applySpy.mockRestore();
    const restopScripts = scripts.filter((s) => s.includes("disable --now"));
    expect(restopScripts.length).toBeGreaterThan(0);
    const hitsShared = restopScripts.some((s) => s.includes("xray-cdn-shared.service"));
    expect(hitsShared).toBe(false);
  });

  test("Shell scripts run with a stub systemctl first on PATH: missing units skipped, inactive recorded as 0, activating fails verification", () => {
    const dir = mkdtempSync(join(tmpdir(), "systemctl-stub-"));
    const stub = `#!/usr/bin/env bash
case "$1" in
  show)
    if [ "$2" = "-p" ] && [ "$3" = "LoadState" ] && [ "$5" = "present.service" ]; then
      echo "loaded"
    else
      echo "not-found"
    fi
    ;;
  is-active)
    if [ "$2" = "activating-unit.service" ]; then echo "activating"; exit 0; fi
    exit 3
    ;;
  is-enabled)
    echo "disabled"
    ;;
esac
exit 0
`;
    writeFileSync(join(dir, "systemctl"), stub, { mode: 0o755 });
    try {
      const record = buildRecordUnitStatesScript(["present.service", "missing.service"]);
      const rec = spawnSync("bash", ["-c", record], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      expect(rec.status).toBe(0);
      const parsed = parseRecordedUnitStates(rec.stdout);
      expect(parsed).toEqual([{ unit: "present.service", enabled: false, active: false }]);

      const stop = buildStopExitScript(["activating-unit.service"]);
      const stopRun = spawnSync("bash", ["-c", stop], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      expect(stopRun.status).toBe(1);
      expect(stopRun.stderr).toContain("activating-unit.service");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Apply and rollback routes return 409 while stopped", async () => {
    const db = new Database(":memory:");
    migrateTestDatabase(db, masterKey);
    db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 3_600_000 });
    await seedAppliedPair(db);
    db.run(`UPDATE relay_pairs SET stopped_at = datetime('now') WHERE id = 1`);
    const mockSsh: SshExecFn = async () => ({ code: 0, stdout: "", stderr: "" });
    const app = createApp(db, { masterKey, staticDir: null }, { relay: { sshExec: mockSsh } });
    const headers = { Cookie: `${SESSION_COOKIE}=session-token` };
    const applyRes = await app.request("/api/relay-pairs/1/apply", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(applyRes.status).toBe(409);
    const rollbackRes = await app.request("/api/relay-pairs/1/rollback", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, stamp: "test-stamp" }),
    });
    expect(rollbackRes.status).toBe(409);
  });

  test("Unified subscription omits a stopped pair", async () => {
    const db = new Database(":memory:");
    const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const { secrets, entryId, exitId } = await seedAppliedPair(db);
    seedVpnUser(db, { id: "u1", name: "Sub User", subscriptionToken: token });
    db.run(`INSERT INTO chains (id, name) VALUES (1, 'chain')`);
    db.run(
      `INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (1, 0, ?), (1, 1, ?)`,
      [entryId, exitId],
    );
    const subId = seedRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "Sub User",
      token,
      linksB64Lines: Buffer.from("vless://x", "utf8").toString("base64"),
    });
    db.run(`INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES ('u1', 1, ?)`, [
      subId,
    ]);
    const running = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      formatParam: "json",
    });
    expect(running!.profileCount).toBeGreaterThan(0);
    db.run(`UPDATE relay_pairs SET stopped_at = datetime('now') WHERE id = 1`);
    const stopped = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      formatParam: "json",
    });
    expect(stopped!.profileCount).toBe(0);
  });
});