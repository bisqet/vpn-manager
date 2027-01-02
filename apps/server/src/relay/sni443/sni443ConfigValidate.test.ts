import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertRelayTestBinaryPresent,
  envWithXrayAssets,
  resolveSingboxTestBin,
  resolveXrayTestBin,
} from "../../testHelpers/relayTestBinaries";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { withDefaultRelayConfig } from "../defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { buildRelayRenderContext } from "../relayRenderContext";
import { renderExitXraySidecarConfig, renderVlessVisionSingboxConfig } from "../relaySidecarAuth";
import { relayPairConfigSchema } from "../types";
import { allocatePortsForPair } from "../portAllocator";
import { upsertPairSniAllocation } from "./hostSni443Db";
import { syncConfigAllocatedFromDb } from "./sniAllocator";
import { ensureSni443SingboxListenPorts, sni443AllocationPurposeKey } from "./sni443ListenPorts";
import { allocatedRealitySniOptional, legacyDirectRealitySni } from "./resolveSni";
import { singboxSni443AlternateRenderInput } from "./sni443ListenPorts";

const SINGBOX_BIN = resolveSingboxTestBin();
const XRAY_BIN = resolveXrayTestBin();

function substituteSelfSignedCerts(jsonText: string, certPath: string, keyPath: string): string {
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -keyout '${keyPath}' -out '${certPath}' -days 1 -subj '/CN=test'`,
    { stdio: "pipe" },
  );
  return jsonText
    .replace(/"certificateFile":\s*"[^"]+"/g, `"certificateFile": "${certPath}"`)
    .replace(/"keyFile":\s*"[^"]+"/g, `"keyFile": "${keyPath}"`)
    .replace(/"certPath":\s*"[^"]+"/g, `"certPath": "${certPath}"`)
    .replace(/"keyPath":\s*"[^"]+"/g, `"keyPath": "${keyPath}"`);
}

function singboxCheck(json: string): void {
  assertRelayTestBinaryPresent("sing-box", SINGBOX_BIN);
  if (!existsSync(SINGBOX_BIN)) return;
  const dir = mkdtempSync(join(tmpdir(), "sni443-singbox-check-"));
  const path = join(dir, "config.json");
  writeFileSync(path, json);
  const res = spawnSync(SINGBOX_BIN, ["check", "-c", path], { encoding: "utf8" });
  try {
    expect(res.status).toBe(0);
    console.log("sni443-config-validate: sing-box check executed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function xrayRunTest(json: string): void {
  assertRelayTestBinaryPresent("xray", XRAY_BIN);
  if (!existsSync(XRAY_BIN)) return;
  const dir = mkdtempSync(join(tmpdir(), "sni443-xray-check-"));
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const path = join(dir, "config.json");
  writeFileSync(path, substituteSelfSignedCerts(json, cert, key));
  const res = spawnSync(XRAY_BIN, ["run", "-test", "-c", path], {
    encoding: "utf8",
    cwd: dir,
    env: envWithXrayAssets(),
  });
  try {
    expect(res.status).toBe(0);
    if (res.status !== 0) {
      expect(res.stderr || res.stdout).toBe("");
    }
    console.log("sni443-config-validate: xray run -test executed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("sni443 rendered configs validate", () => {
  test("sing-box vision uses string server_name plus optional sni443 inbound when allocated≠legacy", async () => {
    const db = openTestDatabase();
    const masterKey = testMasterKey();
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const entryProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '203.0.113.1', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exitProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('x', '203.0.113.2', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const pairId = 7;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'p', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(pairId, entryProfileId, exitProfileId);

    const portRef = (purpose: string, port: number) => ({
      port,
      protocol: "tcp" as const,
      bindScope: "loopback" as const,
      purpose,
    });
    const base = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
    });
    const allocatedSnis = {
      vision: "alloc-vision.example.test",
      yahoo: "alloc-yahoo.example.test",
    };
    let config = relayPairConfigSchema.parse({
      ...base,
      sni443: { enabled: true },
      allocatedPorts: {
        backboneLinkKey: `bb-${pairId}`,
        shareBackbone: false,
        entry: { vision: portRef("vision", 9443), yahoo: portRef("yahoo", 51468) },
        exit: { vision: portRef("vision", 9443), yahoo: portRef("yahoo", 51468) },
      },
    });
    for (const purpose of ["vision", "yahoo"] as const) {
      upsertPairSniAllocation(db, {
        entryProfileId,
        pairId,
        purpose,
        sni: allocatedSnis[purpose],
      });
    }
    config = syncConfigAllocatedFromDb(db, pairId, config);
    config = ensureSni443SingboxListenPorts(db, {
      pairId,
      entryProfileId,
      exitProfileId,
      config,
      allocatedSnis,
    });
    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId,
      exitProfileId,
      config,
    });

    let secrets = await generateRelayPairSecrets();
    secrets = await ensureVisionRealityMaterial(secrets);
    const vision = secrets.panelRealityByTag!["relay-vision"]!;
    const tcpRel = secrets.panelRealityByTag!["relay-tcp-reality"]!;

    const json = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      serverName: legacyDirectRealitySni(config, "vision"),
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers: [{ token: "a".repeat(32), disabled: false }],
      lockSeed: secrets.subscriptionSyncKey,
      sni443Alternate: singboxSni443AlternateRenderInput(config, ctx),
      tcpReality: {
        listenPort: 51468,
        serverName: legacyDirectRealitySni(config, "yahoo"),
        privateKeyB64: tcpRel.privateKeyB64,
        shortIds: tcpRel.shortIds,
      },
    });
    const doc = JSON.parse(json) as {
      inbounds: {
        tag?: string;
        tls?: {
          server_name?: string;
          reality?: { handshake?: { server?: string; server_port?: number } };
        };
        listen_port?: number;
      }[];
    };
    for (const ib of doc.inbounds) {
      expect(Array.isArray(ib.tls?.server_name)).toBe(false);
    }
    for (const ib of doc.inbounds.filter((i) => i.tag?.endsWith("-sni443-in"))) {
      expect(ib.tls?.server_name).toBeTruthy();
      expect(ib.tls?.reality?.handshake?.server).toBe(ib.tls?.server_name);
      expect(ib.tls?.reality?.handshake?.server_port).toBe(443);
    }
    expect(doc.inbounds.some((ib) => ib.tls?.server_name === allocatedSnis.vision)).toBe(true);
    expect(doc.inbounds.some((ib) => ib.listen_port === ctx.allocatedPorts.exit[sni443AllocationPurposeKey("vision")]?.port)).toBe(
      true,
    );
    singboxCheck(json);
  });

  test("xray exit uses dedicated sni443 inbound when allocated≠legacy", async () => {
    const base = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
    });
    const config = relayPairConfigSchema.parse({
      ...base,
      sni443: {
        enabled: true,
        allocated: { xreality: "alloc-xhttp.example.test", selfsteal: "alloc-self.example.test" },
      },
    });
    const db = openTestDatabase();
    const masterKey = testMasterKey();
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const entryProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('e', '203.0.113.3', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exitProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('x', '203.0.113.4', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const pairId = 11;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'p', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(pairId, entryProfileId, exitProfileId);
    const allocatedPorts = allocatePortsForPair(db, {
      pairId,
      entryProfileId,
      exitProfileId,
      shareBackbone: false,
    });
    let secrets = await generateRelayPairSecrets();
    secrets = await ensureVisionRealityMaterial(secrets);
    let configWithPorts = relayPairConfigSchema.parse({ ...config, allocatedPorts });
    for (const purpose of ["xreality", "selfsteal"] as const) {
      upsertPairSniAllocation(db, {
        entryProfileId,
        pairId,
        purpose,
        sni: config.sni443!.allocated![purpose]!,
      });
    }
    configWithPorts = syncConfigAllocatedFromDb(db, pairId, configWithPorts);
    configWithPorts = ensureSni443SingboxListenPorts(db, {
      pairId,
      entryProfileId,
      exitProfileId,
      config: configWithPorts,
      allocatedSnis: config.sni443!.allocated!,
    });
    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId,
      exitProfileId,
      config: configWithPorts,
    });
    const raw = renderExitXraySidecarConfig({
      config: configWithPorts,
      secrets,
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      tlsName: config.exitAddresses.tlsName!,
      subscribers: [{ token: "a".repeat(32), disabled: false }],
      lockSeed: secrets.subscriptionSyncKey,
      ctx,
    });
    const xhttpLegacy = legacyDirectRealitySni(config, "xreality");
    const alloc = allocatedRealitySniOptional(config, "xreality", ctx)!;
    const doc = JSON.parse(raw) as {
      inbounds: {
        tag?: string;
        streamSettings?: {
          realitySettings?: { serverNames?: string[]; dest?: string };
        };
      }[];
    };
    const primary = doc.inbounds.find((i) => i.tag === "xhttp-reality-in");
    expect(primary?.streamSettings?.realitySettings?.serverNames).toEqual([xhttpLegacy]);
    const alt = doc.inbounds.find((i) => i.tag === "xhttp-reality-sni443-in");
    expect(alt?.streamSettings?.realitySettings?.serverNames).toEqual([alloc]);
    expect(alt?.streamSettings?.realitySettings?.dest).toBe(`${alloc}:443`);
    const sni443Inbounds = doc.inbounds.filter((i) => i.tag?.endsWith("-sni443-in"));
    expect(sni443Inbounds.length).toBeGreaterThan(0);
    for (const ib of sni443Inbounds) {
      const names = ib.streamSettings?.realitySettings?.serverNames;
      expect(names?.length).toBe(1);
      if (ib.tag === "xhttp-selfsteal-sni443-in") continue;
      expect(ib.streamSettings?.realitySettings?.dest).toBe(`${names![0]}:443`);
    }
    xrayRunTest(raw);
  });
});