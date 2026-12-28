import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import {
  backboneTlsLadderOpts,
  renderIsolatedBackboneTlsProvisionScript,
} from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan, defaultSslipDomainForExit } from "./xrayTieredBackbone/tier2Domain";
import {
  renderXrayTieredEntryFiles,
  renderXrayTieredExitFiles,
} from "./xrayTieredBackbone/renderBundle";
import { backboneLayout } from "./relayBackboneLayout";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import { applyRelayPair } from "./relayApply";
import { mockRemoteFetchStdout } from "./relayRemoteMock";
import { finalizeRelayApplyErrorMessage } from "./relayApplyErrors";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function bashN(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status).toBe(0);
}

function seedIsolatedPair(db: Database, pairId: number) {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', 'working', '203.0.113.2') RETURNING id`,
  );
  const entry = ins.get("entry", "entry.fix5.test")!.id;
  const exit = ins.get("exit", "exit.fix5.test")!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `pair-${pairId}`, entry, exit);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    shareBackbone: true,
  });
  const config = withDefaultRelayConfig({
    name: `pair-${pairId}`,
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: defaultSslipDomainForExit("203.0.113.2") },
    allocatedPorts,
  });
  return { entry, exit, config };
}

function runTlsScriptWithStubs(script: string, stubSetup: (bin: string) => void): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const root = mkdtempSync(join(tmpdir(), "vpnmgr-tls-stub-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["certbot", "nginx", "ss", "ufw", "systemctl", "apt-get"]) {
    writeFileSync(join(bin, name), "#!/bin/bash\nexit 0\n");
    chmodSync(join(bin, name), 0o755);
  }
  stubSetup(bin);
  const scriptPath = join(root, "provision.sh");
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
  const r = spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}


describe("isolated relay fix-5", () => {
  test("legacy sidecar install script keeps master docker and openssl layout", () => {
    const legacy = renderExitSidecarInstallScript();
    expect(legacy).toContain("docker pull");
    expect(legacy).toContain("/opt/vpn-manager/test-tuic/tuic.crt");
    expect(legacy).toContain('2>/dev/null || true');
    expect(legacy).not.toContain("ensure_cert");
    const withConfig = renderExitSidecarInstallScript(
      withDefaultRelayConfig({
        name: "legacy-sidecar",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
      }),
    );
    expect(withConfig).toBe(legacy);
  });

  test("TLS provision script passes bash -n", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit, config } = seedIsolatedPair(db, 50);
    const ctx = buildRelayRenderContext({ pairId: 50, entryProfileId: entry, exitProfileId: exit, config });
    const plan = resolveTier2TlsPlan(config, ctx)!;
    bashN(renderIsolatedBackboneTlsProvisionScript(plan, config, ctx));
  });

  test("custom cert valid and expired paths", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit, config } = seedIsolatedPair(db, 51);
    const custom = {
      ...config,
      sidecarTls: {
        verified: true,
        domain: "custom.fix5.example",
        certPath: "/tmp/vpnmgr-fix5-good.crt",
        keyPath: "/tmp/vpnmgr-fix5-good.key",
      },
    };
    const ctx = buildRelayRenderContext({
      pairId: 51,
      entryProfileId: entry,
      exitProfileId: exit,
      config: custom,
    });
    const plan = resolveTier2TlsPlan(custom, ctx)!;
    const script = renderIsolatedBackboneTlsProvisionScript(plan, custom, ctx);
    spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "/tmp/vpnmgr-fix5-good.key",
      "-out",
      "/tmp/vpnmgr-fix5-good.crt",
      "-days",
      "30",
      "-subj",
      "/CN=custom.fix5.example",
    ]);
    const good = spawnSync("sudo", ["-n", "bash", "-c", script], { encoding: "utf8" });
    if (good.status !== 0 && !good.stderr.includes("a password is required")) {
      throw new Error(`custom cert script failed: ${good.stderr}\n${good.stdout}`);
    }
    if (good.status === 0) {
      expect(good.stdout).toContain("BACKBONE_TLS=available");
    }

    spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "/tmp/vpnmgr-fix5-bad.key",
      "-out",
      "/tmp/vpnmgr-fix5-bad.crt",
      "-days",
      "0",
      "-subj",
      "/CN=custom.fix5.example",
    ]);
    const badConfig = {
      ...custom,
      sidecarTls: {
        ...custom.sidecarTls,
        certPath: "/tmp/vpnmgr-fix5-bad.crt",
        keyPath: "/tmp/vpnmgr-fix5-bad.key",
      },
    };
    const badPlan = resolveTier2TlsPlan(badConfig, ctx)!;
    const badScript = renderIsolatedBackboneTlsProvisionScript(badPlan, badConfig, ctx);
    const bad = spawnSync("bash", ["-c", badScript], { encoding: "utf8" });
    expect(bad.status).toBe(1);
  });

  test("render ladder and tier2 vhost across modes and backboneTls availability", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const secrets = await generateRelayPairSecrets();
    const modes: EffectiveBackboneNetworkMode[] = ["free", "auto", "censored"];
    for (const available of [true, false]) {
      for (const mode of modes) {
        const { entry, exit, config } = seedIsolatedPair(db, 60 + modes.indexOf(mode) + (available ? 0 : 10));
        const domain = defaultSslipDomainForExit(config.exitAddresses.ipv4);
        const withTls = {
          ...config,
          backboneTls: { domain, available, checkedAt: new Date().toISOString() },
        };
        const ctx = buildRelayRenderContext({
          pairId: 60,
          entryProfileId: entry,
          exitProfileId: exit,
          config: withTls,
        });
        const layout = backboneLayout(ctx);
        const entryFiles = renderXrayTieredEntryFiles(withTls, secrets, ctx, {
          effectiveBackboneMode: mode,
        });
        const exitFiles = renderXrayTieredExitFiles(withTls, secrets, ctx, { effectiveBackboneMode: mode });
        const entryLadder = JSON.parse(entryFiles[layout.ladderPath]!).tiers as string[];
        const exitLadder = JSON.parse(exitFiles[layout.exitLadderPath]!).tiers as string[];
        expect(entryLadder).toEqual(exitLadder);
        const tier2InLadder = entryLadder.includes("tier2-xhttp-tls");
        const hasVhost = layout.tier2NginxConfPath in exitFiles;
        expect(hasVhost).toBe(tier2InLadder);
        if (!available) {
          expect(backboneTlsLadderOpts(withTls).tier2Enabled).toBe(false);
        }
      }
    }
  });

  test("finalizeRelayApplyErrorMessage respects output cap", () => {
    const long = "x".repeat(10_000);
    const out = finalizeRelayApplyErrorMessage(long);
    expect(out.length).toBeLessThanOrEqual(4000 + 20);
  });

  test("applyRelayPair restores backboneTls and redacts errors before rollback", async () => {
    const prev = process.env.RELAY_E2E_LOCAL_XRAY;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_INJECT_FAIL_PHASE = "backup";
    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const { entry, exit, config } = seedIsolatedPair(db, 70);
    db.query(
      `UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ? WHERE id IN (?, ?)`,
    ).run(sshEnc.ciphertext, sshEnc.nonce, entry, exit);
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    const configJson = JSON.stringify({
      ...config,
      backboneTls: { domain: defaultSslipDomainForExit("203.0.113.2"), available: false, checkedAt: "2020-01-01T00:00:00.000Z" },
    });
    db.query(
      `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, apply_status = 'draft' WHERE id = 70`,
    ).run(configJson, enc.ciphertext, enc.nonce);

    const recorded: string[] = [];
    let tlsProvisioned = false;
    const sshExec: SshExecFn = async ({ host, remoteScript }) => {
      recorded.push(remoteScript);
      if (remoteScript.includes("BACKBONE_TLS=") || remoteScript.includes("MUST_HAVE=")) {
        tlsProvisioned = true;
        bashN(remoteScript);
        return { code: 0, stdout: "BACKBONE_TLS=available\n", stderr: "" };
      }
      if (remoteScript.includes("RELAY_E2E_INJECT_FAIL_PHASE=backup")) {
        return {
          code: 1,
          stdout: "",
          stderr: `phase failed ${secrets.subscriptionSyncKey}`,
        };
      }
      if (remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (remoteScript.includes("sha256sum") || remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const files: Record<string, string> = {};
      return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
    };

    let errMsg = "";
    try {
      await applyRelayPair({ db, masterKey, relayPairId: 70, sshExec, force: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg.length).toBeGreaterThan(0);
    expect(errMsg).not.toContain(secrets.subscriptionSyncKey);
    const cfg = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = 70").get()!
        .config_json,
    );
    expect(cfg.backboneTls.available).toBe(false);

    for (const s of recorded.filter((s) => s.includes("rollback") || s.includes("/var/backups/vpn-manager-relay"))) {
      bashN(s);
    }
    process.env.RELAY_E2E_LOCAL_XRAY = prev;
    delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
  });
});