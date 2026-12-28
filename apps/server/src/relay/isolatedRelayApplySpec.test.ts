import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { listRelaySubscriberDetailRows } from "../db/relaySubscriberSecrets";
import { prepareProtectedDb, seedRelaySubscriber } from "../testHelpers/protectedSeed";
import type { SshExecFn } from "../vpn/sshExec";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayDesiredState } from "./relayDesiredState";
import { buildEntryRelayApplyPhases, buildExitRelayApplyPhases } from "./applyPhases";
import { backboneLayout } from "./relayBackboneLayout";
import { pairStaysLegacyOnApply } from "./isolatedRelay";
import {
  buildRelayRenderContext,
  configWithSyncedRatholePorts,
  sidecarReloadScriptPath,
} from "./relayRenderContext";
import { buildChainTeardownPlan, pairTeardownScope } from "./relayTeardown";

function mockRelaySshStdout(script: string): string {
  const fetchPaths = [...script.matchAll(/echo "___FILE___([^"]+)___"/g)].map((m) => m[1]!);
  const lines: string[] = [];
  for (const p of fetchPaths) {
    lines.push(`___FILE___${p}___`, "___BYTES___0___", "___END___");
  }
  const checked = [
    ...script.matchAll(/if \[ -f '([^']+)' \]/g),
    ...script.matchAll(/if \[ ! -f ([^\s]+) \]/g),
  ]
    .map((m) => m[1]!.replace(/^'|'$/g, ""))
    .filter((p) => !fetchPaths.includes(p));
  for (const p of checked) {
    lines.push(`___MISSING___${p}___`);
  }
  lines.push("___FETCH_DONE___");
  return `${lines.join("\n")}\n`;
}

const mockSsh: SshExecFn = async (opts) => ({
  code: 0,
  stdout: mockRelaySshStdout(opts.remoteScript ?? ""),
  stderr: "",
});

function isolatedPairFixture() {
  const db = new Database(":memory:");
  prepareProtectedDb(db);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('e', '203.0.113.10', 22, 'root', X'', X'')`,
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('x', '203.0.113.11', 22, 'root', X'', X'')`,
  );
  const entryId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'e'`).get()!.id;
  const exitId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'x'`).get()!.id;
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
     VALUES (9, 'iso-pending', ?, ?, '{}')`,
    [entryId, exitId],
  );
  const allocated = allocatePortsForPair(db, {
    pairId: 9,
    entryProfileId: entryId,
    exitProfileId: exitId,
    shareBackbone: false,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
  });
  const config = withDefaultRelayConfig({
    name: "iso-apply-spec",
    shareBackbone: false,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "test.example" },
    allocatedPorts: allocated,
  });
  return { db, entryId, exitId, config, pairId: 9 };
}

describe("isolated relay apply spec checklist", () => {
  test("buildRelayDesiredState: ports, sidecars, phases, no legacy subs pipeline", async () => {
    const { db, entryId, exitId, config, pairId } = isolatedPairFixture();
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(new Uint8Array(32), secrets);
    db.run(
      `UPDATE relay_pairs SET name = 'iso', config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = ?`,
      [JSON.stringify(config), enc.ciphertext, enc.nonce, pairId],
    );
    seedRelaySubscriber(db, {
      relayPairId: pairId,
      displayName: "alice",
      token: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      linksB64Lines: "",
    });

    const state = await buildRelayDesiredState({
      db,
      relayPairId: pairId,
      config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "203.0.113.10", port: 22, user: "root", password: "x" },
      exitConn: { host: "203.0.113.11", port: 22, user: "root", password: "x" },
    });

    const allPaths = new Set([
      ...Object.keys(state.entryDesired),
      ...Object.keys(state.exitDesired),
    ]);
    expect(allPaths.has("/root/vpn-subs/users/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/sub.txt")).toBe(false);
    expect([...allPaths].some((p) => p.includes("vpn-subs-sync-p9"))).toBe(false);

    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
    });
    const layout = backboneLayout(ctx);
    const synced = configWithSyncedRatholePorts(ctx, config);
    const syncedServices = synced.ratholeServices ?? [];
    for (const svc of syncedServices.filter((s) => s.name !== "subs" && s.name !== "yahoo_slitok")) {
      const entryPort = config.allocatedPorts!.entry[svc.name]!.port;
      const exitPort = config.allocatedPorts!.exit[svc.name]!.port;
      expect(svc.entryBindPort).toBe(entryPort);
      expect(svc.exitLocalPort).toBe(exitPort);
    }

    const sidecarPaths = [...allPaths].filter((p) => p.includes("/sidecars/p9/"));
    expect(sidecarPaths.length).toBeGreaterThan(0);
    const sidecarBlob = sidecarPaths.map((p) => state.exitDesired[p] ?? "").join("\n");
    expect(sidecarBlob).toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");

    const subRow = listRelaySubscriberDetailRows(db, pairId)[0];
    expect(subRow?.links_b64_lines).toBeTruthy();
    expect(subRow?.xray_json).toBeTruthy();
    const links = Buffer.from(subRow!.links_b64_lines, "base64").toString("utf8");
    expect(links).toContain(`:${config.allocatedPorts!.entry.hy2!.port}`);

    const changedEntry = new Set(Object.keys(state.entryDesired));
    const changedExit = new Set(Object.keys(state.exitDesired));
    const entryPhases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [...changedEntry],
      changedPaths: changedEntry,
      renderCtx: ctx,
      xrayTieredBackbone: true,
    });
    const exitPhases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [...changedExit],
      changedPaths: changedExit,
      renderCtx: ctx,
      xrayTieredBackbone: true,
      skipExitSubsPipeline: true,
    });

    const phaseScript = [...entryPhases, ...exitPhases].map((p) => p.script).join("\n");
    const requiredFiles = [...phaseScript.matchAll(/if \[ ! -f '([^']+)' \]/g)].map((m) => m[1]!);
    for (const f of requiredFiles) {
      expect(allPaths.has(f)).toBe(true);
    }

    for (const unit of [layout.backboneUnit, layout.xrayExitUnit]) {
      const unitPath = `/etc/systemd/system/${unit}`;
      expect(allPaths.has(unitPath)).toBe(true);
      const body = state.entryDesired[unitPath] ?? state.exitDesired[unitPath] ?? "";
      const cfgMatch = body.match(/-c\s+(\S+)/);
      if (cfgMatch?.[1]) {
        expect(allPaths.has(cfgMatch[1])).toBe(true);
      }
    }

    expect(pairStaysLegacyOnApply(withDefaultRelayConfig({ name: "leg" }), "2020-01-01")).toBe(true);
    expect(pairStaysLegacyOnApply(config, null)).toBe(false);

    const scope = pairTeardownScope(db, pairId, entryId, exitId, config);
    expect(scope.includeSharedBackbone).toBe(true);
    const entryTeardown = buildChainTeardownPlan(config, "entry", 22, scope);
    const exitTeardown = buildChainTeardownPlan(config, "exit", 22, scope);
    const entryRenderedUnits = Object.keys(state.entryDesired).filter(
      (p) => p.startsWith("/etc/systemd/system/") && p.endsWith(".service"),
    );
    const exitRenderedUnits = Object.keys(state.exitDesired).filter(
      (p) => p.startsWith("/etc/systemd/system/") && p.endsWith(".service"),
    );
    const entryPlanned = new Set(entryTeardown.units);
    const exitPlanned = new Set(exitTeardown.units);
    const sharedHostUnits = new Set([
      "vpn-geo-refresh-entry.service",
      "vpn-geo-refresh-entry.timer",
      "vpn-geo-refresh-exit.service",
      "vpn-geo-refresh-exit.timer",
    ]);
    for (const unitPath of entryRenderedUnits) {
      const unit = unitPath.replace("/etc/systemd/system/", "");
      if (sharedHostUnits.has(unit)) continue;
      expect(entryPlanned.has(unit)).toBe(true);
    }
    for (const unitPath of exitRenderedUnits) {
      const unit = unitPath.replace("/etc/systemd/system/", "");
      if (sharedHostUnits.has(unit)) continue;
      expect(exitPlanned.has(unit)).toBe(true);
    }
    const blob = [...Object.values(state.entryDesired), ...Object.values(state.exitDesired)].join("\n");
    const namespacedScripts = [
      ...allPaths,
      ...[...blob.matchAll(/\/usr\/local\/(?:sbin|bin)\/vpn-[a-z0-9-]+-p\d+[^\s'"\s]*/g)].map((m) => m[0]!),
    ].filter((p) => p.includes(`p${pairId}`) || p.includes(ctx.pairNs));
    const plannedPaths = new Set([...entryTeardown.paths, ...exitTeardown.paths]);
    for (const scriptPath of namespacedScripts) {
      if (scriptPath.endsWith(".service")) continue;
      expect(plannedPaths.has(scriptPath) || allPaths.has(scriptPath)).toBe(true);
    }
  });

  test("two isolated pairs on same host profiles get disjoint ports and paths", async () => {
    const { db, entryId, exitId, config: configA } = isolatedPairFixture();

    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('e2', '203.0.113.10', 22, 'root', X'', X'')`,
    );
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('x2', '203.0.113.11', 22, 'root', X'', X'')`,
    );
    const entryId2 = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'e2'`).get()!.id;
    const exitId2 = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'x2'`).get()!.id;
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (10, 'iso-b-slot', ?, ?, '{}')`,
      [entryId2, exitId2],
    );

    const allocA = allocatePortsForPair(db, {
      pairId: 9,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const allocB = allocatePortsForPair(db, {
      pairId: 10,
      entryProfileId: entryId,
      exitProfileId: exitId,
      shareBackbone: false,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });

    void configA;
    const configB = withDefaultRelayConfig({
      name: "iso-b",
      shareBackbone: false,
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.11", tlsName: "test.example" },
      allocatedPorts: allocB,
    });

    db.run(`UPDATE relay_pairs SET name = 'iso-b', config_json = ? WHERE id = 10`, [JSON.stringify(configB)]);

    const entryPortsA = new Set(Object.values(allocA.entry).map((p) => p.port));
    const entryPortsB = new Set(Object.values(allocB.entry).map((p) => p.port));
    for (const p of entryPortsA) {
      expect(entryPortsB.has(p)).toBe(false);
    }

    const ctxA = buildRelayRenderContext({ pairId: 9, entryProfileId: entryId, exitProfileId: exitId, config: configA });
    const ctxB = buildRelayRenderContext({
      pairId: 10,
      entryProfileId: entryId2,
      exitProfileId: exitId2,
      config: configB,
    });
    expect(ctxA.pairNs).not.toBe(ctxB.pairNs);
    expect(sidecarReloadScriptPath(ctxA)).not.toBe(sidecarReloadScriptPath(ctxB));
  });
});