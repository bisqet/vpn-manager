import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DEFAULT_XRAY_DOWNLOAD_VERSION } from "../../../../scripts/download-xray";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayDesiredState } from "./relayDesiredState";
import {
  buildEntryRelayApplyPhases,
  buildExitRelayApplyPhases,
  renderCoreBinsInstallScript,
} from "./applyPhases";
import {
  formatRelayApplyPhaseError,
  trimApplyErrorOutput,
} from "./relayApplyErrors";
import { buildRelayRenderContext } from "./relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { renderXrayTieredEntryFiles, renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";
import { backboneLayout } from "./relayBackboneLayout";
import {
  RELAY_XRAY_BIN,
  RELAY_XRAY_SHA256_BY_ARCH,
  RELAY_XRAY_VERSION,
  renderPinnedXrayInstallBlock,
} from "./relayXrayBinary";
import { buildExitStatsProbeScript } from "./relayTrafficCollector";
import { ensureCdnFallbackSecrets } from "./cdnFallback/secrets";
import { activeCdnFallback } from "./cdnFallback/schema";
import { xrayCdnConfigPath } from "./cdnFallback/render";
import { exitSidecarConfigPath } from "./relaySidecarAuth";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import type { SshExecFn } from "../vpn/sshExec";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import { execSync } from "node:child_process";

const XRAY_BIN = join(import.meta.dir, "../../../../tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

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
    effectiveBackboneMode: "auto",
    cdnFallbackEnabled: true,
  });
  const config = withDefaultRelayConfig({
    name: "iso-xray-pin",
    shareBackbone: false,
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.11", tlsName: "vpn.example.com" },
    sidecarTls: { verified: true, domain: "vpn.example.com" },
    allocatedPorts: allocated,
  });
  const secrets = await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(new Uint8Array(32), secrets);
  db.run(
    `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ? WHERE id = 9`,
    [JSON.stringify(config), enc.ciphertext, enc.nonce],
  );
  const ctx = buildRelayRenderContext({
    pairId: 9,
    entryProfileId: entryId,
    exitProfileId: exitId,
    config,
  });
  return { db, entryId, exitId, config, secrets, pairId: 9, ctx };
}

function withBackboneTlsAvailable<T extends { backboneTls?: unknown }>(config: T, domain: string): T {
  return {
    ...config,
    backboneTls: { available: true, domain, checkedAt: new Date().toISOString() },
  };
}

function substituteSelfSignedCerts(jsonText: string, certPath: string, keyPath: string): string {
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -keyout '${keyPath}' -out '${certPath}' -days 1 -subj '/CN=test'`,
    { stdio: "pipe" },
  );
  return jsonText
    .replace(/"certificateFile":\s*"[^"]+"/g, `"certificateFile": "${certPath}"`)
    .replace(/"keyFile":\s*"[^"]+"/g, `"keyFile": "${keyPath}"`);
}

describe("isolated relay pinned xray", () => {
  test("download-xray default matches relay pinned version constant", () => {
    expect(DEFAULT_XRAY_DOWNLOAD_VERSION).toBe(RELAY_XRAY_VERSION);
  });

  test("tiered isolated install_bins uses pinned path and never touches /usr/local/bin/xray", async () => {
    const { config, ctx, db, entryId, exitId, secrets, pairId } = await isolatedPairFixture();
    const desired = await buildRelayDesiredState({
      db,
      relayPairId: pairId,
      config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "h", port: 22, user: "root", password: "x" },
      exitConn: { host: "h2", port: 22, user: "root", password: "x" },
    });
    const entryBins = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config,
      renderCtx: ctx,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(desired.entryDesired)),
    }).find((p) => p.id === "install_bins")!.script;
    expect(entryBins).toContain(RELAY_XRAY_BIN);
    expect(entryBins).toContain(RELAY_XRAY_SHA256_BY_ARCH["64"]);
    expect(entryBins).not.toContain("/usr/local/bin/xray");
    expect(entryBins).not.toContain("ensure_local_bin xray");

    const exitBins = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config,
      renderCtx: ctx,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(desired.exitDesired)),
      desiredPaths: new Set(Object.keys(desired.exitDesired)),
    }).find((p) => p.id === "install_bins")!.script;
    expect(exitBins).toContain(RELAY_XRAY_BIN);
    expect(exitBins).toContain("ensure_local_bin sing-box");
    expect(exitBins).not.toContain("ensure_local_bin xray");
  });

  test("legacy cdn xray install bumps to v26.11.9 only when missing", () => {
    const script = renderCoreBinsInstallScript({
      dockerE2e: false,
      cdnPrereqs: { installXray: true },
    });
    expect(script).toContain(`v${RELAY_XRAY_VERSION}/Xray-linux`);
    expect(script).not.toContain("v25.8.3");
  });

  test("isolated systemd units reference pinned bin; legacy uses /usr/local/bin/xray", async () => {
    const { config, ctx, secrets } = await isolatedPairFixture();
    const layout = backboneLayout(ctx);
    const entryUnits = renderXrayTieredEntryFiles(config, secrets, ctx);
    expect(entryUnits[`/etc/systemd/system/${layout.backboneUnit}`]).toContain(RELAY_XRAY_BIN);
    expect(entryUnits[`/etc/systemd/system/${layout.backboneWatchdogUnit}`]).toContain(
      `Environment=XRAY_BIN=${RELAY_XRAY_BIN}`,
    );
    const exitUnits = renderXrayTieredExitFiles(config, secrets, ctx);
    expect(exitUnits[`/etc/systemd/system/${layout.xrayExitUnit}`]).toContain(RELAY_XRAY_BIN);

    const legacy = withDefaultRelayConfig({
      name: "leg",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2" },
    });
    const legacyEntry = renderEntryRelayFiles(legacy, secrets).files;
    expect(legacyEntry["/etc/systemd/system/vpn-backbone.service"]).toContain(
      "ExecStart=/usr/local/bin/xray run",
    );
    expect(legacyEntry["/etc/systemd/system/vpn-backbone-watchdog.service"]).not.toContain(
      "Environment=XRAY_BIN=",
    );
  });

  test("validate_configs precedes systemd for isolated pairs", async () => {
    const { config, ctx, db, secrets, pairId } = await isolatedPairFixture();
    const desired = await buildRelayDesiredState({
      db,
      relayPairId: pairId,
      config,
      secrets,
      sshExec: mockSsh,
      entryConn: { host: "h", port: 22, user: "root", password: "x" },
      exitConn: { host: "h2", port: 22, user: "root", password: "x" },
    });
    const entryPhases = buildEntryRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config,
      renderCtx: ctx,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(desired.entryDesired)),
    });
    const entryIds = entryPhases.map((p) => p.id);
    const ei = entryIds.indexOf("validate_configs");
    const es = entryIds.indexOf("systemd");
    expect(ei).toBeGreaterThan(-1);
    expect(es).toBeGreaterThan(ei);
    const validate = entryPhases.find((p) => p.id === "validate_configs")!.script;
    expect(validate).toContain("run -test");
    expect(validate).toContain("sing-box check");

    const exitPhases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      config,
      renderCtx: ctx,
      xrayTieredBackbone: true,
      changedPaths: new Set(Object.keys(desired.exitDesired)),
      desiredPaths: new Set(Object.keys(desired.exitDesired)),
    });
    const exitIds = exitPhases.map((p) => p.id);
    const xi = exitIds.indexOf("validate_configs");
    const xs = exitIds.indexOf("systemd");
    expect(xi).toBeGreaterThan(-1);
    expect(xs).toBeGreaterThan(xi);
    for (const phase of [...entryPhases, ...exitPhases]) {
      assertBashSyntax(phase.script);
    }
  });

  test("free mode with backbone TLS uses tier2 cert plan for free vless tiers", async () => {
    const { config, ctx, secrets } = await isolatedPairFixture();
    const plan = resolveTier2TlsPlan(config, ctx)!;
    const withTls = withBackboneTlsAvailable(config, plan.domain);
    const freeMode: EffectiveBackboneNetworkMode = "free";
    const entryJson = JSON.parse(
      renderXrayTieredEntryFiles(withTls, secrets, ctx, { effectiveBackboneMode: freeMode })[
        backboneLayout(ctx).xrayConfigPath
      ]!,
    );
    const free2 = entryJson.outbounds.find((o: { tag: string }) => o.tag === "free2-vless-tls");
    expect(free2.streamSettings.tlsSettings.serverName).toBe(plan.domain);

    const exitJson = JSON.parse(
      renderXrayTieredExitFiles(withTls, secrets, ctx, { effectiveBackboneMode: freeMode })[
        backboneLayout(ctx).xrayExitConfigPath
      ]!,
    );
    const inb = exitJson.inbounds.find((i: { tag: string }) => i.tag === "free2-vless-tls-in");
    const cert = inb.streamSettings.tlsSettings.certificates[0];
    expect(cert.certificateFile).toBe(plan.certPath);
    expect(cert.keyFile).toBe(plan.keyPath);
  });

  test("exit stats probe uses pinned bin with fallback when xrayBin set", () => {
    const legacy = buildExitStatsProbeScript({ statsSecret: "sec" });
    expect(legacy).toContain("/usr/local/bin/xray api statsquery");
    expect(legacy).not.toContain("xray_bin=");
    const pinned = buildExitStatsProbeScript({ statsSecret: "sec", xrayBin: RELAY_XRAY_BIN });
    expect(pinned).toContain(RELAY_XRAY_BIN);
    expect(pinned).toContain("xray_bin=/usr/local/bin/xray; fi");
  });

  test("error output dedupes lines and truncates on line boundary", () => {
    const dedupedOnly = trimApplyErrorOutput("alpha\nbeta\nalpha\nbeta\n", "");
    expect(dedupedOnly).toBe("alpha\nbeta");
    const noisy = "y".repeat(2000) + "\ntail-marker";
    const trimmed = trimApplyErrorOutput(noisy, "");
    expect(trimmed).toContain("…\n");
    expect(trimmed.length).toBeLessThanOrEqual(1500);
    expect(trimmed).toContain("tail-marker");

    const phase = formatRelayApplyPhaseError({
      side: "entry",
      profileLabel: "e",
      phaseTitle: "Validate relay configs",
      stdout: "line1\nline2\nline1",
      stderr: "",
      exitCode: 1,
    });
    expect(phase).toContain("line2");
    expect(phase.split("\n").filter((l) => l === "line1").length).toBe(1);
  });

  test("pinned install block: reuse existing binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "vpn-xray-pin-"));
    const bin = join(dir, "xray");
    writeFileSync(
      bin,
      `#!/bin/sh\necho 'Xray ${RELAY_XRAY_VERSION} Custom'\n`,
      { mode: 0o755 },
    );
    const script = `set -euo pipefail\narch=x86_64\n${renderPinnedXrayInstallBlock({ binPath: bin })}`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("pinned install sandbox: fresh install, checksum failure cleans temp", () => {
    const dir = mkdtempSync(join(tmpdir(), "vpn-xray-sandbox-"));
    const bin = join(dir, "xray");
    const stubZip = join(dir, "stub.zip");
    writeFileSync(stubZip, "not-a-zip");

    function writeStubSha(failChecksum: boolean) {
      const body = failChecksum
        ? `if [ "$1" = "-c" ]; then echo "sha256sum: mismatch" >&2; exit 1; fi`
        : `if [ "$1" = "-c" ]; then exit 0; fi`;
      writeFileSync(
        join(dir, "sha256sum"),
        `#!/bin/sh\n${body}\nexec /usr/bin/sha256sum "$@"\n`,
        { mode: 0o755 },
      );
    }

    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh\ncp '${stubZip}' "$3"\n`,
      { mode: 0o755 },
    );
    writeStubSha(true);
    const failScript = `set -euo pipefail
arch=x86_64
export PATH="${dir}:$PATH"
${renderPinnedXrayInstallBlock({ binPath: bin })}
`;
    expect(spawnSync("bash", ["-c", failScript], { encoding: "utf8" }).status).not.toBe(0);
    expect(existsSync(bin)).toBe(false);

    const fakeXrayDir = mkdtempSync(join(tmpdir(), "vpn-xray-fake-"));
    const fakeXray = join(fakeXrayDir, "xray");
    writeFileSync(
      fakeXray,
      `#!/bin/sh\necho 'Xray ${RELAY_XRAY_VERSION} ok'\n`,
      { mode: 0o755 },
    );
    const zipPath = join(dir, "good.zip");
    spawnSync("bash", ["-c", `cd '${fakeXrayDir}' && zip -q '${zipPath}' xray`]);
    writeStubSha(false);
    writeFileSync(
      join(dir, "unzip"),
      `#!/bin/sh\nout="$5"\nmkdir -p "$out"\ncp '${fakeXray}' "$out/xray"\nchmod +x "$out/xray"\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "curl"), `#!/bin/sh\ncp '${zipPath}' "$3"\n`, { mode: 0o755 });
    const okScript = `set -euo pipefail
arch=x86_64
export PATH="${dir}:$PATH"
${renderPinnedXrayInstallBlock({ binPath: bin })}
`;
    const ok = spawnSync("bash", ["-c", okScript], { encoding: "utf8" });
    if (ok.status !== 0) {
      throw new Error(ok.stderr || ok.stdout);
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeXrayDir, { recursive: true, force: true });
  });

  const modes: EffectiveBackboneNetworkMode[] = ["censored", "free", "auto"];

  for (const mode of modes) {
    test.skipIf(!HAS_XRAY_BIN)(`isolated xray run -test (${mode}, no backbone TLS)`, async () => {
      const { config, ctx, secrets } = await isolatedPairFixture();
      const certDir = mkdtempSync(join(tmpdir(), "vpn-certs-"));
      const cert = join(certDir, "fullchain.pem");
      const key = join(certDir, "key.pem");
      const layout = backboneLayout(ctx);
      const entryFiles = renderXrayTieredEntryFiles(config, secrets, ctx, { effectiveBackboneMode: mode });
      const exitFiles = renderXrayTieredExitFiles(config, secrets, ctx, { effectiveBackboneMode: mode });
      const entryCfg = substituteSelfSignedCerts(
        entryFiles[layout.xrayConfigPath]!,
        cert,
        key,
      );
      const routeCfg = entryFiles[layout.xrayActiveRoutingPath]!;
      const exitCfg = substituteSelfSignedCerts(exitFiles[layout.xrayExitConfigPath]!, cert, key);
      const tmp = mkdtempSync(join(tmpdir(), "vpn-xray-test-"));
      const ep = join(tmp, "entry.json");
      const rp = join(tmp, "route.json");
      const xp = join(tmp, "exit.json");
      writeFileSync(ep, entryCfg);
      writeFileSync(rp, routeCfg);
      writeFileSync(xp, exitCfg);
      expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", ep, "-c", rp], { encoding: "utf8" }).status).toBe(0);
      expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", xp], { encoding: "utf8" }).status).toBe(0);

      const sidecarPath = exitSidecarConfigPath(ctx, "xrayExit", "json");
      const sidecarFile = renderExitRelayFiles(config, secrets, undefined, ctx).files[sidecarPath];
      if (sidecarFile) {
        const sp = join(tmp, "sidecar.json");
        writeFileSync(sp, substituteSelfSignedCerts(sidecarFile, cert, key));
        expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", sp], { encoding: "utf8" }).status).toBe(0);
      }
      rmSync(tmp, { recursive: true, force: true });
      rmSync(certDir, { recursive: true, force: true });
    });
  }

  test.skipIf(!HAS_XRAY_BIN)("isolated CDN xray config passes run -test with vlessenc", async () => {
    const { config, ctx, secrets: base } = await isolatedPairFixture();
    const withCdn = withDefaultRelayConfig({
      ...config,
      cdnFallback: {
        enabled: true,
        provider: "custom",
        deliveryDomain: "edge.example.com",
        vlessencEnabled: true,
      },
    });
    const secrets = ensureCdnFallbackSecrets(base).secrets;
    const exitBundle = renderExitRelayFiles(withCdn, secrets, undefined, ctx);
    const cf = activeCdnFallback(withCdn)!;
    const cdnJson = exitBundle.files[xrayCdnConfigPath(cf.serviceName)]!;
    const certDir = mkdtempSync(join(tmpdir(), "vpn-cdn-cert-"));
    const cert = join(certDir, "fullchain.pem");
    const key = join(certDir, "key.pem");
    const path = join(certDir, "cdn.json");
    writeFileSync(path, substituteSelfSignedCerts(cdnJson, cert, key));
    expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", path], { encoding: "utf8" }).status).toBe(0);
    rmSync(certDir, { recursive: true, force: true });
  });
});