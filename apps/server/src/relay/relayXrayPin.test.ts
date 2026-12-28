import { describe, expect, test } from "bun:test";
import { createPublicKey, createPrivateKey } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { buildBackupScript } from "./relayApplyPaths";
import { buildExitStatsProbeScript } from "./relayTrafficCollector";
import { ensureCdnFallbackSecrets, hasUsableCdnVlessenc } from "./cdnFallback/secrets";
import { migrate } from "../db/migrate";
import { attachFieldCodec } from "../db/fieldCodec";
import { createCdnEndpoint, ensureCdnEndpointVlessenc, patchCdnEndpoint } from "../cdnEndpoints/db";
import { configureOriginLocalPlan } from "../cdnEndpoints/configureOrigin";
import { encodeCdnEndpointSecretsForStorage, CDN_ENDPOINT_VLESS_DEC_COL } from "../cdnEndpoints/rowSecrets";
import type { CdnEndpointRow } from "../cdnEndpoints/schema";
import { mergeXrayOnChainObservabilityLog } from "../observability/onChainLogConfig";
import { activeCdnFallback } from "./cdnFallback/schema";
import { xrayCdnConfigPath } from "./cdnFallback/render";
import { exitSidecarConfigPath } from "./relaySidecarAuth";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import type { SshExecFn } from "../vpn/sshExec";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import { execSync } from "node:child_process";

const XRAY_BIN = join(import.meta.dir, "../../../../tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

/** Trailing noise so head|grep -q on version output fails under pipefail if reintroduced. */
const XRAY_VERSION_EXTRA_OUTPUT = "x".repeat(70 * 1024);

function fakeXrayBody(versionLine: string): string {
  return `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '${versionLine}'
  printf '%s' '${XRAY_VERSION_EXTRA_OUTPUT}'
  exit 0
fi
exit 0
`;
}
function vlessencPublicFromDecryption(decryption: string): string {
  const seedB64 = decryption.split(".").pop()!;
  const seed = Buffer.from(seedB64, "base64url");
  const pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
  const priv = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" });
  return Buffer.from(pub.subarray(pub.length - 32)).toString("base64url");
}

function runXrayConfigTests(opts: {
  mode: EffectiveBackboneNetworkMode;
  withBackboneTls: boolean;
}): void {
  test.skipIf(!HAS_XRAY_BIN && !process.env.CI)(
    `isolated xray run -test (${opts.mode}${opts.withBackboneTls ? ", backbone TLS" : ""})`,
    async () => {
      if (process.env.CI && !HAS_XRAY_BIN) {
        throw new Error("CI requires tools/xray/xray — run bun run download-xray");
      }
      const { config, ctx, secrets } = await isolatedPairFixture();
      const plan = resolveTier2TlsPlan(config, ctx)!;
      const baseConfig = opts.withBackboneTls ? withBackboneTlsAvailable(config, plan.domain) : config;
      const certDir = mkdtempSync(join(tmpdir(), "vpn-certs-"));
      const cert = join(certDir, "fullchain.pem");
      const key = join(certDir, "key.pem");
      const layout = backboneLayout(ctx);
      const entryFiles = renderXrayTieredEntryFiles(baseConfig, secrets, ctx, {
        effectiveBackboneMode: opts.mode,
      });
      const exitFiles = renderXrayTieredExitFiles(baseConfig, secrets, ctx, {
        effectiveBackboneMode: opts.mode,
      });
      const entryCfg = substituteSelfSignedCerts(entryFiles[layout.xrayConfigPath]!, cert, key);
      const routeCfg = entryFiles[layout.xrayActiveRoutingPath]!;
      const exitCfg = substituteSelfSignedCerts(exitFiles[layout.xrayExitConfigPath]!, cert, key);
      const work = mkdtempSync(join(tmpdir(), "vpn-xray-cwd-"));
      const ep = join(work, "entry.json");
      const rp = join(work, "route.json");
      const xp = join(work, "exit.json");
      writeFileSync(ep, entryCfg);
      writeFileSync(rp, routeCfg);
      writeFileSync(xp, exitCfg);
      expect(
        spawnSync(XRAY_BIN, ["run", "-test", "-c", ep, "-c", rp], { encoding: "utf8", cwd: work }).status,
      ).toBe(0);
      expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", xp], { encoding: "utf8", cwd: work }).status).toBe(0);

      const sidecarPath = exitSidecarConfigPath(ctx, "xrayExit", "json");
      const sidecarFile = renderExitRelayFiles(baseConfig, secrets, undefined, ctx).files[sidecarPath];
      expect(sidecarFile).toBeDefined();
      const sp = join(work, "sidecar.json");
      writeFileSync(sp, substituteSelfSignedCerts(sidecarFile!, cert, key));
      expect(spawnSync(XRAY_BIN, ["run", "-test", "-c", sp], { encoding: "utf8", cwd: work }).status).toBe(0);
      expect(readdirSync(work)).not.toContain("-");

      rmSync(work, { recursive: true, force: true });
      rmSync(certDir, { recursive: true, force: true });
    },
  );
}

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
    expect(pinned.indexOf(`xray_bin='${RELAY_XRAY_BIN}'`)).toBeLessThan(pinned.indexOf("api statsquery"));
    expect(pinned).toContain('"$xray_bin" api statsquery');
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

    const tailLen = 1498;
    const marker = "LINE-AT-CUT\n";
    const prefixLen = 200;
    const lineStart = `${"a".repeat(prefixLen)}\n${marker}${"b".repeat(tailLen - marker.length)}`;
    const cut = trimApplyErrorOutput(lineStart, "");
    const remaining = lineStart.slice(-tailLen);
    expect(remaining.startsWith("LINE-AT-CUT")).toBe(true);
    expect(remaining.length).toBe(tailLen);
    expect(cut).toBe(`…\n${remaining}`);
  });

  test("on-chain xray log paths use stdout not dash file", () => {
    const merged = mergeXrayOnChainObservabilityLog({ log: { access: "-", error: "-" } });
    expect((merged.log as { access: string }).access).toBe("");
    expect((merged.log as { error: string }).error).toBe("");
  });

  test("legacy core bins install matches master layout apart from xray version", () => {
    const script = renderCoreBinsInstallScript({ dockerE2e: false, cdnPrereqs: { installXray: true } });
    expect(script).not.toContain("ensure_local_bin");
    expect(script).toContain(`v${RELAY_XRAY_VERSION}/Xray-linux`);
    expect(script.indexOf("command -v rathole >/dev/null")).toBeLessThan(script.indexOf("command -v sing-box >/dev/null"));
    expect(script.indexOf("command -v sing-box >/dev/null")).toBeLessThan(script.indexOf("command -v xray >/dev/null"));
  });

  test("ensureCdnFallbackSecrets independent vlessenc pairs", async () => {
    const secrets = await generateRelayPairSecrets();
    const base = {
      ...secrets,
      exitXrayVlessencDecryption: undefined,
      exitXrayVlessencEncryption: undefined,
      cdnEdgeTokenHex: "aa".repeat(16),
      cdnVlessencServerDecryption: undefined,
      cdnVlessencClientEncryption: undefined,
    };
    const gen = ensureCdnFallbackSecrets(base);
    expect(gen.generated).toBe(true);
    expect(gen.secrets.cdnEdgeTokenHex).toBe(base.cdnEdgeTokenHex);
    const dec = gen.secrets.cdnVlessencServerDecryption!;
    const enc = gen.secrets.cdnVlessencClientEncryption!;
    expect(hasUsableCdnVlessenc(dec, enc)).toBe(true);
    expect(enc.split(".").pop()).toBe(vlessencPublicFromDecryption(dec));

    const usable = {
      ...base,
      cdnVlessencServerDecryption: dec,
      cdnVlessencClientEncryption: enc,
    };
    expect(ensureCdnFallbackSecrets(usable).generated).toBe(false);

    const broken = ensureCdnFallbackSecrets({
      ...usable,
      cdnVlessencServerDecryption: "mlkem768x25519plus.native.600s:bad",
      cdnVlessencClientEncryption: enc,
    });
    expect(broken.generated).toBe(true);
    expect(hasUsableCdnVlessenc(broken.secrets.cdnVlessencServerDecryption, broken.secrets.cdnVlessencClientEncryption)).toBe(
      true,
    );
  });

  test("cdn endpoint vlessenc create, patch, and repair", () => {
    const db = new Database(":memory:");
    const masterKey = new Uint8Array(32).fill(9);
    attachFieldCodec(db, masterKey);
    migrate(db);
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('o', '203.0.113.9', 22, 'root', X'', X'')`,
    );
    const row = createCdnEndpoint(db, {
      label: "edge",
      provider: "custom",
      originProfileId: 1,
      deliveryDomain: "cdn.example.test",
      vlessencEnabled: false,
    });
    const enabled = patchCdnEndpoint(db, row.id, { vlessencEnabled: true })!;
    const dec = enabled.vlessenc_server_decryption;
    const enc = enabled.vlessenc_client_encryption;
    expect(hasUsableCdnVlessenc(dec, enc)).toBe(true);
    expect(enc.split(".").pop()).toBe(vlessencPublicFromDecryption(dec));

    const rawCol = db
      .query<Record<string, string>, [number]>(`SELECT ${CDN_ENDPOINT_VLESS_DEC_COL} AS dec FROM cdn_endpoints WHERE id = ?`)
      .get(row.id)!;
    expect(rawCol.dec).not.toBe(dec);

    const stored = encodeCdnEndpointSecretsForStorage(db, {
      edgeTokenHex: row.edge_token_hex,
      vlessencServerDecryption: "mlkem768x25519plus.native.600s:broken",
    });
    db.query(`UPDATE cdn_endpoints SET ${CDN_ENDPOINT_VLESS_DEC_COL} = ?, vlessenc_client_encryption = ? WHERE id = ?`).run(
      stored[CDN_ENDPOINT_VLESS_DEC_COL as keyof typeof stored],
      "mlkem768x25519plus.native.0rtt:broken",
      row.id,
    );
    const repaired = ensureCdnEndpointVlessenc(db, row.id)!;
    expect(hasUsableCdnVlessenc(repaired.vlessenc_server_decryption, repaired.vlessenc_client_encryption)).toBe(true);
  });

  test("configure-origin script uses pinned xray and passes bash -n without vlessenc", () => {
    const db = new Database(":memory:");
    attachFieldCodec(db, new Uint8Array(32).fill(9));
    migrate(db);
    db.run(
      `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES ('o', '203.0.113.9', 22, 'root', X'', X'')`,
    );
    const row = createCdnEndpoint(db, {
      label: "edge",
      provider: "custom",
      originProfileId: 1,
      deliveryDomain: "cdn.example.test",
      vlessencEnabled: false,
    });
    const { script } = configureOriginLocalPlan(row as CdnEndpointRow, "203.0.113.9");
    expect(script).toContain(RELAY_XRAY_BIN);
    expect(script).toContain("run -test");
    assertBashSyntax(script);
  });

  test("watchdog verify_live_rules accepts free ladder mapping from lsrules JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "vpn-wd-"));
    const fakeXray = join(dir, "fake-xray.sh");
    const ladder = {
      tiers: ["free3-hy2", "tier5-reverse", "tier1-reality"],
      forwardInboundTags: ["fwd-subs"],
    };
    writeFileSync(join(dir, "backbone-ladder.json"), JSON.stringify(ladder));
    const lsrulesPath = join(dir, "lsrules.json");
    writeFileSync(
      lsrulesPath,
      JSON.stringify(
        {
          rules: [
            { ruleTag: "probe-tier3", tag: "free3-hy2" },
            { ruleTag: "probe-tier5", tag: "tier5-reverse" },
            { ruleTag: "probe-tier1", tag: "tier1-reality" },
            { ruleTag: "active-probe-route", tag: "free3-hy2" },
            { ruleTag: "active-backbone", tag: "free3-hy2" },
          ],
        },
        null,
        4,
      ),
    );
    writeFileSync(
      fakeXray,
      `#!/bin/sh
if [ "$1" = "api" ] && [ "$2" = "lsrules" ]; then
  cat '${lsrulesPath}'
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );
    const py = `
import json, os, sys
os.environ["ETC_DIR"] = ${JSON.stringify(dir)}
os.environ["STATE_DIR"] = ${JSON.stringify(join(dir, "state"))}
os.environ["XRAY_BIN"] = ${JSON.stringify(fakeXray)}
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir, "xrayTieredBackbone"))})
import watchdog
doc = json.load(open(os.path.join(os.environ["ETC_DIR"], "backbone-ladder.json")))
assert watchdog.verify_live_rules("free3-hy2", doc) is True
swaps = []
def no_probe(*a, **k):
    return None
def track_swap(tier, doc, reason):
    swaps.append(tier)
    return "mock"
watchdog.probe_candidates_parallel = no_probe
watchdog.hot_swap_tier = track_swap
st = {"active_tier": "tier5-reverse", "tier_stats": {}}
winner, _ = watchdog.run_failover(st, doc, "test", exclude="tier5-reverse", regime_doc={"regime": "FREE_PREFERRED"})
assert winner == "tier5-reverse"
assert "tier6-cdn" not in swaps
`;
    const r = spawnSync("python3", ["-B", "-c", py], { encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(r.stderr || r.stdout);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("pinned install block: reuse existing binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "vpn-xray-pin-"));
    const bin = join(dir, "xray");
    writeFileSync(bin, fakeXrayBody(`Xray ${RELAY_XRAY_VERSION} Custom`), { mode: 0o755 });
    const script = `set -euo pipefail\narch=x86_64\n${renderPinnedXrayInstallBlock({ binPath: bin })}`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("pinned install sandbox: curl -o, stub unzip, TMPDIR cleanup", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "vpn-xray-sandbox-"));
    const bin = join(sandbox, "xray");
    const tools = join(sandbox, "tools");
    const tmpHome = join(sandbox, "tmp");
    mkdirSync(tools, { recursive: true });
    mkdirSync(tmpHome, { recursive: true });
    writeFileSync(join(sandbox, "stub.zip"), "zip-bytes");

    const fakeXraySrc = join(sandbox, "fake-xray-bin");
    writeFileSync(fakeXraySrc, fakeXrayBody(`Xray ${RELAY_XRAY_VERSION} Custom`), { mode: 0o755 });

    writeFileSync(
      join(tools, "curl"),
      `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cp '${join(sandbox, "stub.zip")}' "$out"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(tools, "sha256sum"),
      `#!/bin/sh
if [ "$1" = "-c" ]; then
  echo "sha256sum: mock.zip: FAILED" >&2
  echo "sha256sum: WARNING: 1 computed checksum did NOT match" >&2
  exit 1
fi
exec /usr/bin/sha256sum "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(tools, "unzip"),
      `#!/bin/sh
dest=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then dest="$2"; shift 2; continue; fi
  shift
done
mkdir -p "$dest"
cp '${fakeXraySrc}' "$dest/xray"
chmod +x "$dest/xray"
`,
      { mode: 0o755 },
    );

    const runInSandbox = (expectOk: boolean) => {
      const script = `set -euo pipefail
arch=x86_64
export PATH="${tools}:$PATH"
export TMPDIR="${tmpHome}"
mkdir -p "$TMPDIR"
${renderPinnedXrayInstallBlock({ binPath: bin })}
`;
      const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: sandbox });
      if (expectOk) {
        if (r.status !== 0) throw new Error(r.stderr || r.stdout);
        expect(existsSync(bin)).toBe(true);
      } else {
        expect(r.status).not.toBe(0);
        expect((r.stderr || r.stdout).toLowerCase()).toContain("checksum");
        expect(existsSync(bin)).toBe(false);
      }
      const leftover = readdirSync(tmpHome).filter((n) => n.startsWith("tmp."));
      expect(leftover).toEqual([]);
    };

    runInSandbox(false);
    writeFileSync(
      join(tools, "sha256sum"),
      `#!/bin/sh
if [ "$1" = "-c" ]; then exit 0; fi
exec /usr/bin/sha256sum "$@"
`,
      { mode: 0o755 },
    );
    runInSandbox(true);
    rmSync(sandbox, { recursive: true, force: true });
  });

  function pinnedInstallSandbox(
    fakeExtractedVersionLine: string,
    opts?: { existingVersionLine?: string },
  ) {
    const sandbox = mkdtempSync(join(tmpdir(), "vpn-xray-sandbox-"));
    const bin = join(sandbox, "xray");
    const tools = join(sandbox, "tools");
    const tmpHome = join(sandbox, "tmp");
    mkdirSync(tools, { recursive: true });
    mkdirSync(tmpHome, { recursive: true });
    if (opts?.existingVersionLine) {
      writeFileSync(bin, fakeXrayBody(opts.existingVersionLine), { mode: 0o755 });
    }
    writeFileSync(join(sandbox, "stub.zip"), "zip-bytes");
    const fakeXraySrc = join(sandbox, "fake-xray-bin");
    writeFileSync(fakeXraySrc, fakeXrayBody(fakeExtractedVersionLine), { mode: 0o755 });
    writeFileSync(
      join(tools, "curl"),
      `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cp '${join(sandbox, "stub.zip")}' "$out"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(tools, "sha256sum"),
      `#!/bin/sh
if [ "$1" = "-c" ]; then exit 0; fi
exec /usr/bin/sha256sum "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(tools, "unzip"),
      `#!/bin/sh
dest=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then dest="$2"; shift 2; continue; fi
  shift
done
mkdir -p "$dest"
cp '${fakeXraySrc}' "$dest/xray"
chmod +x "$dest/xray"
`,
      { mode: 0o755 },
    );
    const script = `set -euo pipefail
arch=x86_64
export PATH="${tools}:$PATH"
export TMPDIR="${tmpHome}"
mkdir -p "$TMPDIR"
${renderPinnedXrayInstallBlock({ binPath: bin })}
`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: sandbox });
    return { sandbox, bin, r };
  }

  test("pinned install fails on extracted version mismatch and leaves no binary", () => {
    const { sandbox, bin, r } = pinnedInstallSandbox("Xray 25.0.0 Custom");
    expect(r.status).not.toBe(0);
    expect(r.stderr || r.stdout).toContain("xray version mismatch after unzip");
    expect(existsSync(bin)).toBe(false);
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("pinned install replaces existing binary with wrong version", () => {
    const { sandbox, bin, r } = pinnedInstallSandbox(`Xray ${RELAY_XRAY_VERSION} Custom`, {
      existingVersionLine: "Xray 25.0.0 stale",
    });
    expect(r.status).toBe(0);
    expect(existsSync(bin)).toBe(true);
    const ver = spawnSync(bin, ["version"], { encoding: "utf8" });
    expect(ver.stdout).toContain(`Xray ${RELAY_XRAY_VERSION} `);
    rmSync(sandbox, { recursive: true, force: true });
  });

  function runCompactUnitEnablementBackup(
    systemctlBody: string,
    unit: string,
  ): { lines: string[]; sandbox: string } {
    const sandbox = mkdtempSync(join(tmpdir(), "vpn-backup-compact-"));
    const backupRoot = join(sandbox, "backups");
    const tools = join(sandbox, "tools");
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, "systemctl"), systemctlBody, { mode: 0o755 });
    const stamp = "test-stamp";
    let script = buildBackupScript(stamp, [], [unit], { compactUnitEnablement: true });
    script = script.replace("/var/backups/vpn-manager-relay/", `${backupRoot}/`);
    script = `export PATH="${tools}:$PATH"\n${script}`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    if (r.status !== 0) {
      throw new Error(r.stderr || r.stdout);
    }
    const statePath = join(backupRoot, stamp, "unit-enablement.txt");
    const text = readFileSync(statePath, "utf8").trimEnd();
    return { lines: text === "" ? [] : text.split("\n"), sandbox };
  }

  test("compact unit enablement: systemctl disabled with exit 1", () => {
    const { lines, sandbox } = runCompactUnitEnablementBackup(
      `#!/bin/sh
if [ "$1" = "is-enabled" ]; then
  echo disabled
  exit 1
fi
exit 0
`,
      "vpn-relay.service",
    );
    expect(lines).toEqual(["vpn-relay.service disabled"]);
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("compact unit enablement: empty output with exit 1 yields not-found", () => {
    const { lines, sandbox } = runCompactUnitEnablementBackup(
      `#!/bin/sh
if [ "$1" = "is-enabled" ]; then
  exit 1
fi
exit 0
`,
      "vpn-missing.service",
    );
    expect(lines).toEqual(["vpn-missing.service not-found"]);
    rmSync(sandbox, { recursive: true, force: true });
  });

  const modes: EffectiveBackboneNetworkMode[] = ["censored", "free", "auto"];
  for (const mode of modes) {
    runXrayConfigTests({ mode, withBackboneTls: false });
    runXrayConfigTests({ mode, withBackboneTls: true });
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