import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { applyRelayPair } from "./relayApply";
import {
  buildRelaySubscriberArtifacts,
  buildXrayHy2Outbound,
} from "./relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { exitSidecarDir } from "./relaySidecarAuth";
import { backboneLayout } from "./relayBackboneLayout";
import { parseSidecarCertPinStdout, renderSidecarCertPinScript } from "./sidecarCertPin";
import type { RelayProfileKind } from "./relayProfileNames";
import type { SshExecFn } from "../vpn/sshExec";
import { mockRemoteFetchStdout } from "./relayRemoteMock";
import type { SftpUploadFile } from "../vpn/sshSftp";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";

const masterKey = crypto.getRandomValues(new Uint8Array(32));
const XRAY_DIR = join(import.meta.dir, "../../../../tools/xray");
const XRAY_BIN = join(XRAY_DIR, "xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

function mockIsolatedApplySsh(
  pinHash: string,
  secrets: Awaited<ReturnType<typeof generateRelayPairSecrets>>,
  hostFiles?: { entry: Record<string, string>; exit: Record<string, string> },
): SshExecFn {
  return async ({ remoteScript, host }) => {
    if (remoteScript.includes("sidecar_cert_pin_probe")) {
      return { code: 0, stdout: `SIDECAR_CERT_SHA256=${pinHash}\n`, stderr: "" };
    }
    if (remoteScript.includes("finalize_tls()") && remoteScript.includes("tls_fail()")) {
      return { code: 0, stdout: "BACKBONE_TLS=unavailable\n", stderr: "" };
    }
    if (remoteScript.includes("owner.json")) {
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (remoteScript.includes("___META___")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (remoteScript.includes("ss -H")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (remoteScript.includes("echo DETAIL=relay:")) {
      return {
        code: 0,
        stdout: "BACKBONE=v6\nV6_OK=\nV4_OK=\nDETAIL=relay:1 fast:1 probes:v6=na,v4=na tiered=1\n",
        stderr: "",
      };
    }
    if (remoteScript.includes("echo DETAIL=entry_relay:")) {
      return { code: 0, stdout: "DETAIL=entry_relay:1\n", stderr: "" };
    }
    void secrets;
    void host;
    const files = { ...(hostFiles?.exit ?? {}), ...(hostFiles?.entry ?? {}) };
    return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
  };
}

function seedIsolated(db: Database, pairId: number) {
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', 'working', '203.0.113.2') RETURNING id`,
  );
  const entry = ins.get("entry", `entry.pin.${pairId}.test`)!.id;
  const exit = ins.get("exit", `exit.pin.${pairId}.test`)!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `pair-${pairId}`, entry, exit);
  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    shareBackbone: true,
    effectiveBackboneMode: "censored",
    yahooEnabled: true,
    yahooSlitokEnabled: true,
  });
  const tier2Domain = defaultSslipDomainForExit("203.0.113.2");
  const config = withDefaultRelayConfig({
    name: `pair-${pairId}`,
    shareBackbone: true,
    backboneNetworkMode: "censored",
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: tier2Domain },
    allocatedPorts,
    backboneTls: {
      domain: tier2Domain,
      available: false,
      checkedAt: new Date().toISOString(),
    },
    ratholeServices: [
      { name: "yahoo", protocol: "tcp", entryBindPort: 38_000, exitLocalPort: 38_000 },
      { name: "yahoo_slitok", protocol: "tcp", entryBindPort: 42_801, exitLocalPort: 42_801 },
    ],
  });
  const ctx = buildRelayRenderContext({
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    config,
  });
  return { entry, exit, config, ctx };
}

describe("sidecarCertPin", () => {
  test("hy2 outbound uses finalmask and has no udpmask", () => {
    const ob = buildXrayHy2Outbound({
      tag: "hy2",
      host: "203.0.113.1",
      port: 25443,
      auth: "a:a",
      obfsPassword: "obfs",
      tlsSettings: { serverName: "relay", alpn: ["h3"], allowInsecure: true },
    });
    const ss = ob.streamSettings as Record<string, unknown>;
    expect(ss.udpmask).toBeUndefined();
    expect(ss.finalmask).toEqual({
      udp: [{ type: "salamander", settings: { password: "obfs" } }],
    });
  });

  test("isolated unverified with pin renders pinnedPeerCertSha256 and pcs link param", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { config, ctx } = seedIsolated(db, 1);
    const pin = "a".repeat(64);
    const cfg = { ...config, sidecarCertSha256: pin };
    const secrets = await generateRelayPairSecrets();
    secrets.exitXrayVlessencEncryption = "mlkem768x25519plus.native.0rtt.TESTENC";
    const built = buildRelaySubscriberArtifacts(cfg, secrets, {
      displayName: "alice",
      token: "f".repeat(32),
    });
    void ctx;
    const xr = JSON.stringify(built.xray);
    expect(xr).toContain("pinnedPeerCertSha256");
    expect(xr).not.toContain("allowInsecure");
    const sub = Buffer.from(built.bundle["sub.txt"], "base64").toString("utf8");
    expect(sub).toContain(`pcs=${pin}`);
    expect(sub).not.toContain("allowInsecure=1");
  });

  test("isolated unverified without pin omits hy2 and xhttp-h3 and uses no allowInsecure in xray json", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { config } = seedIsolated(db, 2);
    const secrets = await generateRelayPairSecrets();
    secrets.exitXrayVlessencEncryption = "mlkem768x25519plus.native.0rtt.TESTENC";
    const built = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "alice",
      token: "f".repeat(32),
    });
    const tags = (built.xray.outbounds as { tag: string }[]).map((o) => o.tag);
    expect(tags).not.toContain("hy2");
    expect(tags).not.toContain("hy2-b");
    expect(tags).not.toContain("xhttp-h3");
    expect(JSON.stringify(built.xray)).not.toContain("allowInsecure");
    const routing = built.xray.routing as { balancers?: unknown[]; rules: { balancerTag?: string }[] };
    expect(routing.balancers?.length).toBe(1);
    expect(routing.rules.some((r) => r.balancerTag === "auto")).toBe(true);
    expect(built.xray.observatory).toBeDefined();
  });

  test("verified pair xray hy2 tls unchanged (no pin, no allowInsecure)", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { config } = seedIsolated(db, 3);
    const cfg = {
      ...config,
      sidecarTls: {
        verified: true,
        domain: "sub.example.test",
        certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
        keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
      },
    };
    const secrets = await generateRelayPairSecrets();
    const built = buildRelaySubscriberArtifacts(cfg, secrets, {
      displayName: "alice",
      token: "f".repeat(32),
    });
    const hy2 = (built.xray.outbounds as Record<string, unknown>[]).find((o) => o.tag === "hy2")!;
    const tls = (hy2.streamSettings as { tlsSettings: Record<string, unknown> }).tlsSettings;
    expect(tls.serverName).toBe("sub.example.test");
    expect(tls.allowInsecure).toBe(false);
    expect(tls.pinnedPeerCertSha256).toBeUndefined();
  });

  test("renderSidecarCertPinScript stdout matches node fingerprint and is stable on re-run", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const secrets = await generateRelayPairSecrets();
    const { config, ctx } = seedIsolated(db, 4);
    const dir = await mkdtemp(join(tmpdir(), "sidecar-pin-"));
    const tuicDir = exitSidecarDir(ctx, "tuic");
    const exitEtc = backboneLayout(ctx).exitEtc;
    const certPath = join(dir, "tuic.crt");
    let script = renderSidecarCertPinScript(config, ctx, secrets);
    script = script.replaceAll(tuicDir, dir);
    script = script.replaceAll(exitEtc, join(dir, "exit-etc"));
    const scriptPath = join(dir, "pin.sh");
    await writeFile(scriptPath, script, { mode: 0o755 });
    const runPin = () => {
      const r = spawnSync("bash", [scriptPath], { encoding: "utf8" });
      expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
      return parseSidecarCertPinStdout(r.stdout);
    };
    const first = runPin();
    const second = runPin();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
    const pem = await readFile(certPath);
    const nodeHash = new X509Certificate(pem).fingerprint256.replace(/:/g, "").toLowerCase();
    expect(first).toBe(nodeHash);
  });

  test("parseSidecarCertPinStdout", () => {
    const h = "b".repeat(64);
    expect(parseSidecarCertPinStdout(`noise\nSIDECAR_CERT_SHA256=${h}\n`)).toBe(h);
    expect(parseSidecarCertPinStdout("nope")).toBeUndefined();
  });

  test("applyRelayPair persists sidecar cert pin from exit ssh probe", async () => {
    const pairId = 901;
    const db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const { entry, exit, config, ctx } = seedIsolated(db, pairId);
    db.query(
      `UPDATE vpn_profiles SET ssh_password_ciphertext = ?, ssh_password_nonce = ? WHERE id IN (?, ?)`,
    ).run(sshEnc.ciphertext, sshEnc.nonce, entry, exit);
    const secrets = await ensureRelaySecretsForRender(config, await generateRelayPairSecrets());
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, apply_status = 'draft' WHERE id = ?`,
    ).run(JSON.stringify(config), enc.ciphertext, enc.nonce, pairId);
    const pinHash = "c".repeat(64);
    const pairIds = { pairId, entryProfileId: entry, exitProfileId: exit };
    const effectiveBackboneMode = resolvePairEffectiveBackboneMode(db, entry, exit, config);
    const entryFiles = renderEntryRelayFiles(
      config,
      secrets,
      undefined,
      [],
      ctx,
      pairIds,
      effectiveBackboneMode,
    ).files;
    const renderedExit = renderExitRelayFiles(
      config,
      secrets,
      {},
      ctx,
      pairIds,
      effectiveBackboneMode,
    ).files;
    const exitFiles = {
      ...renderedExit,
      "/etc/vpn-relay/backbone.active": "v6\n",
      "/etc/vpn-relay/rathole-client.toml":
        renderedExit["/etc/vpn-relay/rathole-client.v6.toml"] ?? "",
    };
    const sshExec = mockIsolatedApplySsh(pinHash, secrets, {
      entry: entryFiles,
      exit: exitFiles,
    });
    const sftpUpload = async (
      _conn: { host: string; port: number; user: string; password: string },
      _files: SftpUploadFile[],
    ) => {};
    await applyRelayPair({
      db,
      masterKey,
      relayPairId: pairId,
      sshExec,
      sftpUpload,
    });
    const stored = JSON.parse(
      db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?").get(pairId)!
        .config_json,
    );
    expect(stored.sidecarCertSha256).toBe(pinHash);
  });

  test.skipIf(!HAS_XRAY_BIN)(
    "enriched filter hysteria2+tcpReality without pin keeps balancer and observatory",
    async () => {
      const db = new Database(":memory:");
      migrate(db);
      const { config } = seedIsolated(db, 50);
      const secrets = await generateRelayPairSecrets();
      const input = {
        displayName: "alice",
        token: "d".repeat(32),
        profileKindFilter: new Set<RelayProfileKind>(["hysteria2", "tcpReality"]),
      };
      const enriched = enrichRelaySubscriberArtifacts(
        config,
        secrets,
        input,
        buildRelaySubscriberArtifacts(config, secrets, input),
      );
      const rules = (enriched.xray.routing as { rules: { balancerTag?: string }[] }).rules;
      expect(rules.some((r) => r.balancerTag === "auto")).toBe(true);
      expect(enriched.xray.observatory).toBeDefined();
      const path = join(tmpdir(), `relay-xray-filtered-${Date.now()}.json`);
      await writeFile(path, JSON.stringify(enriched.xray));
      const r = spawnSync(XRAY_BIN, ["run", "-test", "-c", path], {
        encoding: "utf8",
        env: { ...process.env, XRAY_LOCATION_ASSETS: XRAY_DIR },
      });
      expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
    },
  );

  test.skipIf(!HAS_XRAY_BIN)("enriched fully empty xray profile blocks traffic and passes xray run -test", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const { config } = seedIsolated(db, 51);
    const secrets = await generateRelayPairSecrets();
    secrets.panelRealityByTag = undefined;
    const input = {
      displayName: "alice",
      token: "d".repeat(32),
      profileKindFilter: new Set<RelayProfileKind>(["tuic"]),
    };
    const enriched = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      input,
      buildRelaySubscriberArtifacts(config, secrets, input),
    );
    const routing = enriched.xray.routing as { balancers?: unknown[]; rules: { outboundTag?: string }[] };
    expect(routing.balancers).toBeUndefined();
    expect(routing.rules[0]?.outboundTag).toBe("block");
    expect(enriched.xray.observatory).toBeUndefined();
    const path = join(tmpdir(), `relay-xray-empty-${Date.now()}.json`);
    await writeFile(path, JSON.stringify(enriched.xray));
    const r = spawnSync(XRAY_BIN, ["run", "-test", "-c", path], {
      encoding: "utf8",
      env: { ...process.env, XRAY_LOCATION_ASSETS: XRAY_DIR },
    });
    expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
  });

  test.skipIf(!HAS_XRAY_BIN)(
    "enriched isolated xray profiles pass xray run -test with pin, without pin, and verified tls",
    async () => {
      const secrets = await generateRelayPairSecrets();
      const input = { displayName: "alice", token: "d".repeat(32) };

      const cases: { label: string; patch: Record<string, unknown> }[] = [
        { label: "pin", patch: { sidecarCertSha256: "e".repeat(64) } },
        { label: "no-pin", patch: {} },
        {
          label: "verified",
          patch: {
            sidecarTls: {
              verified: true,
              domain: "sub.example.test",
              certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
              keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
            },
          },
        },
      ];

      for (const [i, c] of cases.entries()) {
        const caseDb = new Database(":memory:");
        migrate(caseDb);
        const { config } = seedIsolated(caseDb, 100 + i);
        const cfg = { ...config, ...c.patch };
        const built = buildRelaySubscriberArtifacts(cfg, secrets, input);
        const enriched = enrichRelaySubscriberArtifacts(cfg, secrets, input, built);
        const path = join(tmpdir(), `relay-xray-${c.label}-${Date.now()}.json`);
        await writeFile(path, JSON.stringify(enriched.xray));
        const r = spawnSync(XRAY_BIN, ["run", "-test", "-c", path], {
          encoding: "utf8",
          env: { ...process.env, XRAY_LOCATION_ASSETS: XRAY_DIR },
        });
        expect(r.status, `${c.label}: ${r.stderr}\n${r.stdout}`).toBe(0);
      }
    },
  );
});