import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { defaultSslipDomainForExit } from "./xrayTieredBackbone/tier2Domain";
import { backboneLayout } from "./relayBackboneLayout";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import {
  renderXrayTieredEntryFiles,
  renderXrayTieredExitFiles,
} from "./xrayTieredBackbone/renderBundle";
import { applyRelayPair } from "./relayApply";
import type { SftpUploadFile } from "../vpn/sshSftp";
import type { SshExecFn } from "../vpn/sshExec";
import { buildRelayApplyHealthGateScript } from "./healthProbe";
import { finalizeRelayApplyErrorMessage } from "./relayApplyErrors";
import { mockSidecarReloadExecResponse, mockSidecarStampProbeResponse } from "./relayRemoteMock";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function bashN(script: string): void {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status).toBe(0);
}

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

function seedIsolatedPair(db: Database, pairId: number) {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', 'working', '203.0.113.2') RETURNING id`,
  );
  const entry = ins.get("entry", "entry.fix6c.test")!.id;
  const exit = ins.get("exit", "exit.fix6c.test")!.id;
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

async function preparePairDb(pairId: number) {
  const db = new Database(":memory:");
  migrate(db);
  const sshEnc = await encryptVpnPassword(masterKey, "pw");
  const { entry, exit, config } = seedIsolatedPair(db, pairId);
  db.query(
    `UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ? WHERE id IN (?, ?)`,
  ).run(sshEnc.ciphertext, sshEnc.nonce, entry, exit);
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(masterKey, secrets);
  const configJson = JSON.stringify({
    ...config,
    backboneTls: {
      domain: defaultSslipDomainForExit("203.0.113.2"),
      available: false,
      checkedAt: "2020-01-01T00:00:00.000Z",
    },
  });
  db.query(
    `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, apply_status = 'draft' WHERE id = ?`,
  ).run(configJson, enc.ciphertext, enc.nonce, pairId);
  return { db, entry, exit, config, secrets };
}

type MockSshOpts = {
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>;
  failFetch?: boolean;
  recorded: string[];
  onTls?: () => void;
  sidecarUploads?: Record<string, string>;
};

function buildMockSsh(opts: MockSshOpts): SshExecFn {
  return async ({ remoteScript }) => {
    opts.recorded.push(remoteScript);
    const stampProbe = mockSidecarStampProbeResponse(remoteScript);
    if (stampProbe) return stampProbe;
    const sidecarReload = mockSidecarReloadExecResponse(remoteScript, opts.sidecarUploads ?? {});
    if (sidecarReload) return sidecarReload;
    if (opts.failFetch && /if \[ -f |___FILE___|___MISSING___/.test(remoteScript)) {
      throw new Error(`remote fetch failed ${opts.secrets.subscriptionSyncKey}`);
    }
    if (remoteScript.includes("owner.json")) {
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (remoteScript.includes("___META___")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (remoteScript.includes("finalize_tls()") && remoteScript.includes("tls_fail()")) {
      opts.onTls?.();
      bashN(remoteScript);
      return { code: 0, stdout: "BACKBONE_TLS=available\n", stderr: "" };
    }
    if (remoteScript.includes("ss -H") && !remoteScript.includes("finalize_tls()")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (remoteScript.includes("RELAY_E2E_INJECT_FAIL_PHASE=")) {
      return {
        code: 1,
        stdout: "",
        stderr: `phase failed ${opts.secrets.subscriptionSyncKey}`,
      };
    }
    if (remoteScript.includes("echo DETAIL=entry_relay:")) {
      return { code: 0, stdout: "DETAIL=entry_relay:1\n", stderr: "" };
    }
    if (remoteScript.includes("echo DETAIL=relay:")) {
      return {
        code: 0,
        stdout: "BACKBONE=v6\nV6_OK=\nV4_OK=\nDETAIL=relay:1 fast:1 probes:v6=na,v4=na tiered=1\n",
        stderr: "",
      };
    }
    return { code: 0, stdout: mockRelaySshStdout(remoteScript), stderr: "" };
  };
}

describe("isolated relay fix-6c", () => {
  test("entry health gate uses xray config presence instead of list-unit-files", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit, config } = seedIsolatedPair(db, 1);
    const ctx = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
    });
    const layout = backboneLayout(ctx);
    const script = buildRelayApplyHealthGateScript("entry", { renderCtx: ctx });
    expect(script).toContain(`[ -f ${layout.xrayConfigPath} ]`);
    expect(script).not.toContain("list-unit-files");
    bashN(script);
  });

  test("finalizeRelayApplyErrorMessage respects 4000-char cap", () => {
    const long = "x".repeat(10_000);
    const out = finalizeRelayApplyErrorMessage(long);
    expect(out.length).toBeLessThanOrEqual(4000);
  });

  test("applyRelayPair succeeds without RELAY_E2E_LOCAL_XRAY", async () => {
    const prevLocalXray = process.env.RELAY_E2E_LOCAL_XRAY;
    delete process.env.RELAY_E2E_LOCAL_XRAY;
    try {
    const pairId = 801;
    const { db, entry, exit, config, secrets } = await preparePairDb(pairId);
    const recorded: string[] = [];
    let tlsProvisioned = false;
    const uploads: SftpUploadFile[][] = [];
    const sidecarUploads: Record<string, string> = {};
    const sshExec = buildMockSsh({
      secrets,
      recorded,
      sidecarUploads,
      onTls: () => {
        tlsProvisioned = true;
      },
    });
    const sftpUpload = async (
      _conn: { host: string; port: number; user: string; password: string },
      files: SftpUploadFile[],
    ) => {
      uploads.push(files);
      for (const f of files) sidecarUploads[f.remotePath] = f.content;
    };

    const result = await applyRelayPair({
      db,
      masterKey,
      relayPairId: pairId,
      sshExec,
      sftpUpload,
      force: true,
    });
    expect(result.noop).not.toBe(true);
    expect(tlsProvisioned).toBe(true);

    const cfg = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?").get(pairId)!
        .config_json,
    );
    expect(cfg.backboneTls.available).toBe(true);

    const flatPaths = uploads.flat().map((f) => f.remotePath);
    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId: entry,
      exitProfileId: exit,
      config: cfg,
    });
    const layout = backboneLayout(ctx);
    expect(flatPaths).toContain(layout.xrayConfigPath);
    expect(flatPaths).toContain(layout.xrayExitConfigPath);
    expect(flatPaths.some((p) => p.includes(`/sidecars/p${pairId}/`))).toBe(true);

    const entryLadder = uploads
      .flat()
      .find((f) => f.remotePath === layout.ladderPath)?.content;
    const exitLadder = uploads
      .flat()
      .find((f) => f.remotePath === layout.exitLadderPath)?.content;
    expect(entryLadder).toBeTruthy();
    expect(exitLadder).toBeTruthy();
    const ladderTiers = JSON.parse(entryLadder!).tiers as string[];
    expect(JSON.parse(exitLadder!).tiers).toEqual(ladderTiers);

    const entryXray = uploads.flat().find((f) => f.remotePath === layout.xrayConfigPath)?.content;
    const exitXray = uploads.flat().find((f) => f.remotePath === layout.xrayExitConfigPath)?.content;
    expect(entryXray).toBeTruthy();
    expect(exitXray).toBeTruthy();
    const mode = resolvePairEffectiveBackboneMode(db, entry, exit, cfg);
    const expectedEntry = renderXrayTieredEntryFiles(cfg, secrets, ctx, { effectiveBackboneMode: mode })[
      layout.xrayConfigPath
    ]!;
    const expectedExit = renderXrayTieredExitFiles(cfg, secrets, ctx, { effectiveBackboneMode: mode })[
      layout.xrayExitConfigPath
    ]!;
    for (const tier of ladderTiers) {
      if (expectedEntry.includes(tier)) {
        expect(entryXray).toContain(tier);
      }
      if (expectedExit.includes(tier)) {
        expect(exitXray).toContain(tier);
      }
      expect(expectedEntry.includes(tier) || expectedExit.includes(tier)).toBe(true);
    }

    for (const script of recorded) {
      if (script.trim()) bashN(script);
    }
    } finally {
      if (prevLocalXray === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevLocalXray;
    }
  });

  test("applyRelayPair redacts, rolls back, and restores backboneTls after post-upload failure", async () => {
    const prev = process.env.RELAY_E2E_INJECT_FAIL_PHASE;
    process.env.RELAY_E2E_INJECT_FAIL_PHASE = "deploy_configs";
    const pairId = 802;
    try {
      const { db, secrets } = await preparePairDb(pairId);
      const recorded: string[] = [];
      let tlsProvisioned = false;
      const sshExec = buildMockSsh({
        secrets,
        recorded,
        onTls: () => {
          tlsProvisioned = true;
        },
      });
      let uploaded = false;
      const sftpUpload = async (
        _conn: { host: string; port: number; user: string; password: string },
        files: SftpUploadFile[],
      ) => {
        if (files.length > 0) uploaded = true;
      };

      let errMsg = "";
      try {
        await applyRelayPair({
          db,
          masterKey,
          relayPairId: pairId,
          sshExec,
          sftpUpload,
          force: true,
        });
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      expect(uploaded).toBe(true);
      expect(tlsProvisioned).toBe(true);
      expect(errMsg).not.toContain(secrets.subscriptionSyncKey);
      expect(recorded.some((s) => s.includes("stop_disable_created_unit"))).toBe(true);
      const cfg = JSON.parse(
        db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?").get(pairId)!
          .config_json,
      );
      expect(cfg.backboneTls.available).toBe(false);

      for (const s of recorded.filter(
        (s) => s.includes("rollback") || s.includes("/var/backups/vpn-manager-relay"),
      )) {
        bashN(s);
      }
    } finally {
      if (prev === undefined) delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
      else process.env.RELAY_E2E_INJECT_FAIL_PHASE = prev;
    }
  });

  test("applyRelayPair redacts errors when remote fetch fails before rollback", async () => {
    const pairId = 803;
    const { db, secrets } = await preparePairDb(pairId);
    const recorded: string[] = [];
    const sshExec = buildMockSsh({ secrets, recorded, failFetch: true });

    let errMsg = "";
    try {
      await applyRelayPair({ db, masterKey, relayPairId: pairId, sshExec, force: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).not.toContain(secrets.subscriptionSyncKey);
    expect(errMsg).toContain("[redacted]");
    expect(recorded.some((s) => s.includes("rollback"))).toBe(false);
  });
});