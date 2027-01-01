import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayDesiredState } from "./relayDesiredState";
import {
  buildEntryRelayApplyPhases,
  buildExitRelayApplyPhases,
} from "./applyPhases";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildRelayRenderContext } from "./relayRenderContext";
import { isolatedSkipsPerPairSubsPipeline, tieredIsolatedSkipsRuexit } from "./isolatedRelay";
import { shellSystemctlWithJournal } from "./relayApplyErrors";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import type { SshExecFn } from "../vpn/sshExec";
import { buildChainTeardownScript, pairTeardownScope } from "./relayTeardown";
import { HY2_PORT } from "./relayProfilePorts";

function assertBashSyntax(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`bash -n failed: ${r.stderr || r.stdout}`);
  }
}

function mockRelaySshStdout(script: string): string {
  const fetchPaths = [...script.matchAll(/echo "___FILE___([^"]+)___"/g)].map((m) => m[1]!);
  const lines: string[] = [];
  for (const p of fetchPaths) {
    lines.push(`___FILE___${p}___`, "___BYTES___0___", "___END___");
  }
  lines.push("___FETCH_DONE___");
  return `${lines.join("\n")}\n`;
}

const mockSsh: SshExecFn = async (opts) => ({
  code: 0,
  stdout: mockRelaySshStdout(opts.remoteScript ?? ""),
  stderr: "",
});

function legacyPairFixture() {
  const db = new Database(":memory:");
  prepareProtectedDb(db);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('e', '198.51.100.10', 22, 'root', X'', X'')`,
  );
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES ('x', '198.51.100.20', 22, 'root', X'', X'')`,
  );
  const entryId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'e'`).get()!.id;
  const exitId = db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles WHERE label = 'x'`).get()!.id;
  const config = withDefaultRelayConfig({
    name: "legacy-bash-n",
    entryAddresses: { ipv4: "198.51.100.10" },
    exitAddresses: { ipv4: "198.51.100.20", tlsName: "exit.example" },
  });
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
     VALUES (1, 'legacy', ?, ?, ?)`,
    [entryId, exitId, JSON.stringify(config)],
  );
  return { db, config, pairId: 1 };
}

async function isolatedPairFixture() {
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
     VALUES (9, 'iso', ?, ?, '{}')`,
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
    name: "iso-bash-n",
    shareBackbone: false,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "test.example" },
    allocatedPorts: allocated,
  });
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(new Uint8Array(32), secrets);
  db.run(
    `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 9`,
    [JSON.stringify(config), enc.ciphertext, enc.nonce],
  );
  return { db, entryId, exitId, config, secrets, pairId: 9 };
}

describe("isolated relay fix-3", () => {
  test("apply and rollback remote scripts pass bash -n (legacy and isolated)", async () => {
    const legacy = legacyPairFixture();
    const legacySecrets = await generateRelayPairSecrets();
    const legacyDesired = await buildRelayDesiredState({
      db: legacy.db,
      relayPairId: legacy.pairId,
      config: legacy.config,
      secrets: legacySecrets,
      sshExec: mockSsh,
      entryConn: { host: "h", port: 22, user: "root", password: "x" },
      exitConn: { host: "h2", port: 22, user: "root", password: "x" },
    });
    const legacyEntry = new Set(Object.keys(legacyDesired.entryDesired));
    const legacyExit = new Set(Object.keys(legacyDesired.exitDesired));
    const legacyPhases = [
      ...buildEntryRelayApplyPhases({
        backupStamp: "t",
        backupPaths: [...legacyEntry],
        changedPaths: legacyEntry,
        config: legacy.config,
        xrayTieredBackbone: true,
        desiredPaths: legacyEntry,
      }),
      ...buildExitRelayApplyPhases({
        backupStamp: "t",
        backupPaths: [...legacyExit],
        changedPaths: legacyExit,
        config: legacy.config,
        xrayTieredBackbone: true,
        desiredPaths: legacyExit,
      }),
    ];
    for (const phase of legacyPhases) {
      assertBashSyntax(phase.script);
    }
    assertBashSyntax(
      buildRelayRollbackScript("t", "entry", legacy.config, legacySecrets, {
        changedPaths: legacyEntry,
        xrayTieredBackbone: true,
      }),
    );

    const iso = await isolatedPairFixture();
    const isoDesired = await buildRelayDesiredState({
      db: iso.db,
      relayPairId: iso.pairId,
      config: iso.config,
      secrets: iso.secrets,
      sshExec: mockSsh,
      entryConn: { host: "203.0.113.10", port: 22, user: "root", password: "x" },
      exitConn: { host: "203.0.113.11", port: 22, user: "root", password: "x" },
    });
    const ctx = buildRelayRenderContext({
      pairId: iso.pairId,
      entryProfileId: iso.entryId,
      exitProfileId: iso.exitId,
      config: iso.config,
    });
    const isoEntry = new Set(Object.keys(isoDesired.entryDesired));
    const isoExit = new Set(Object.keys(isoDesired.exitDesired));
    const isoPhases = [
      ...buildEntryRelayApplyPhases({
        backupStamp: "t",
        backupPaths: [...isoEntry],
        changedPaths: isoEntry,
        config: iso.config,
        renderCtx: ctx,
        xrayTieredBackbone: true,
        skipExitSubsPipeline: true,
        desiredPaths: isoEntry,
      }),
      ...buildExitRelayApplyPhases({
        backupStamp: "t",
        backupPaths: [...isoExit],
        changedPaths: isoExit,
        config: iso.config,
        renderCtx: ctx,
        xrayTieredBackbone: true,
        skipExitSubsPipeline: true,
        desiredPaths: isoExit,
      }),
    ];
    for (const phase of isoPhases) {
      assertBashSyntax(phase.script);
    }
    assertBashSyntax(
      buildRelayRollbackScript("t", "exit", iso.config, iso.secrets, {
        changedPaths: isoExit,
        xrayTieredBackbone: true,
        renderCtx: ctx,
      }),
    );
  });

  test("shellSystemctlWithJournal surfaces journal on stderr", () => {
    const body = shellSystemctlWithJournal("restart", "'vpn-test.service'");
    const script = `set -euo pipefail
systemctl() { return 1; }
journalctl() { echo "stub journal tail"; }
${body}`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stub journal tail");
    expect(r.stderr).toContain("systemctl restart");
  });

  test("legacy ruexit nft redirects dokodemo 10882; hy2 uses ru hub SOCKS port", async () => {
    const legacy = legacyPairFixture();
    const secrets = await generateRelayPairSecrets();
    const state = await buildRelayDesiredState({
      db: legacy.db,
      relayPairId: legacy.pairId,
      config: legacy.config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "h", port: 22, user: "root", password: "x" },
      exitConn: { host: "h2", port: 22, user: "root", password: "x" },
    });
    const nft = state.exitDesired["/etc/vpn-relay/ruexit-awg.nft"] ?? "";
    expect(nft).toContain(":10882");
    const exitBlob = Object.values(state.exitDesired).join("\n");
    expect(exitBlob).toContain(String(10881));
    expect(exitBlob).not.toContain(`"listen": ":${HY2_PORT}"`);
  });

  test("tiered isolated pairs skip ruexit render and panel sync gate is adoption-only", async () => {
    const iso = await isolatedPairFixture();
    expect(tieredIsolatedSkipsRuexit(iso.config)).toBe(true);
    expect(isolatedSkipsPerPairSubsPipeline(iso.config)).toBe(true);
    expect(iso.config.adoption?.skipExitSubsPipeline === true).toBe(false);

    const state = await buildRelayDesiredState({
      db: iso.db,
      relayPairId: iso.pairId,
      config: iso.config,
      secrets: iso.secrets,
      sshExec: mockSsh,
      entryConn: { host: "203.0.113.10", port: 22, user: "root", password: "x" },
      exitConn: { host: "203.0.113.11", port: 22, user: "root", password: "x" },
    });
    expect(Object.keys(state.exitDesired).some((p) => p.includes("ruexit"))).toBe(false);
    const install = Object.entries(state.exitDesired).find(([p]) =>
      p.includes("install-sidecars"),
    )?.[1];
    expect(install).toContain("openssl");
    expect(install).toContain("/sidecars/p9/");
  });

  test("isolated exit teardown deletes pair nft table and passes bash -n", async () => {
    const iso = await isolatedPairFixture();
    const scope = pairTeardownScope(iso.db, iso.pairId, iso.entryId, iso.exitId, iso.config);
    const script = buildChainTeardownScript(iso.config, "exit", 22, scope);
    assertBashSyntax(script);
    expect(script).toContain("ruexit_awg_p9");
    expect(script).not.toContain("10.67.67.0/24");
    const noBbScope = { ...scope, includeSharedBackbone: false };
    const scoped = buildChainTeardownScript(iso.config, "entry", 22, noBbScope);
    const entryPorts = new Set(
      Object.values(iso.config.allocatedPorts?.entry ?? {}).map((p) => p.port),
    );
    for (const backbonePort of [24680, 24681]) {
      if (!entryPorts.has(backbonePort)) {
        expect(scoped).not.toContain(`"${backbonePort}:`);
      }
    }
  });
});