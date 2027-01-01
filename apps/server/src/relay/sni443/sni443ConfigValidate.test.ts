import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { withDefaultRelayConfig } from "../defaults";
import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { buildRelayRenderContext } from "../relayRenderContext";
import { renderExitXraySidecarConfig, renderVlessVisionSingboxConfig } from "../relaySidecarAuth";
import { relayPairConfigSchema } from "../types";
import { allocatePortsForPair } from "../portAllocator";
import { upsertPairSniAllocation } from "./hostSni443Db";
import { ensureSni443SingboxListenPorts, sni443AllocationPurposeKey } from "./sni443ListenPorts";
import { syncConfigAllocatedFromDb } from "./sniAllocator";
import { legacyDirectRealitySni, unionRealityServerNames } from "./resolveSni";
import { allocatedRealitySniOptional } from "./resolveSni";
import { singboxSni443AlternateRenderInput } from "./sni443ListenPorts";

const SINGBOX_BIN = process.env.SINGBOX_BIN ?? "/usr/local/bin/sing-box";
const HAS_SINGBOX = existsSync(SINGBOX_BIN);
const XRAY_BIN = process.env.XRAY_BIN ?? join(import.meta.dir, "../../../../tools/xray/xray");
const HAS_XRAY = existsSync(XRAY_BIN);

function singboxCheck(json: string): void {
  if (!HAS_SINGBOX) return;
  const dir = mkdtempSync(join(tmpdir(), "sni443-singbox-check-"));
  const path = join(dir, "config.json");
  writeFileSync(path, json);
  const res = spawnSync(SINGBOX_BIN, ["check", "-c", path], { encoding: "utf8" });
  try {
    expect(res.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function xrayRunTest(json: string): void {
  if (!HAS_XRAY) return;
  const dir = mkdtempSync(join(tmpdir(), "sni443-xray-check-"));
  const path = join(dir, "config.json");
  writeFileSync(path, json);
  const res = spawnSync(XRAY_BIN, ["run", "-test", "-c", path], { encoding: "utf8" });
  try {
    expect(res.status).toBe(0);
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
      inbounds: { tls?: { server_name?: unknown }; listen_port?: number }[];
    };
    for (const ib of doc.inbounds) {
      expect(Array.isArray(ib.tls?.server_name)).toBe(false);
    }
    expect(doc.inbounds.some((ib) => ib.tls?.server_name === allocatedSnis.vision)).toBe(true);
    expect(doc.inbounds.some((ib) => ib.listen_port === ctx.allocatedPorts.exit[sni443AllocationPurposeKey("vision")]?.port)).toBe(
      true,
    );
    singboxCheck(json);
  });

  test("xray exit keeps serverNames union when allocated≠legacy", async () => {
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
    const configWithPorts = relayPairConfigSchema.parse({ ...config, allocatedPorts });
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
    const expected = unionRealityServerNames(xhttpLegacy, alloc);
    const doc = JSON.parse(raw) as {
      inbounds: { streamSettings?: { realitySettings?: { serverNames?: string[] } } }[];
    };
    const xhttp = doc.inbounds.find((i) =>
      i.streamSettings?.realitySettings?.serverNames?.includes(alloc),
    );
    expect(xhttp?.streamSettings?.realitySettings?.serverNames).toEqual(expected);
    xrayRunTest(raw);
  });
});