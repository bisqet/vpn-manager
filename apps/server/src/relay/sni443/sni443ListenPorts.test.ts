import { describe, expect, test } from "bun:test";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { withDefaultRelayConfig } from "../defaults";
import { allocatePortsForPair, loadUsedPortKeys } from "../portAllocator";
import { relayPairConfigSchema } from "../types";
import { upsertPairSniAllocation } from "./hostSni443Db";
import {
  ensureSni443SingboxListenPorts,
  preferredSni443ListenPort,
  sni443AllocationPurposeKey,
} from "./sni443ListenPorts";
import { syncConfigAllocatedFromDb } from "./sniAllocator";
import { legacyDirectRealitySni } from "./resolveSni";
import { generateRelayPairSecrets } from "../keys";
import { buildRelayRenderContext } from "../relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../renderRelayBundle";

describe("sni443 sing-box listen port allocations", () => {
  test("prefers pair-scoped port and picks another when preferred exit port is taken", async () => {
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

    const base = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
    });

    const pairId = 2;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'p2', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(pairId, entryProfileId, exitProfileId);

    const allocatedSnis = {
      vision: "alloc-vision-collision.test",
      yahoo: "alloc-yahoo-collision.test",
    };

    const allocatedPorts = allocatePortsForPair(db, {
      pairId,
      entryProfileId,
      exitProfileId,
      shareBackbone: false,
    });
    let config = relayPairConfigSchema.parse({
      ...base,
      sni443: { enabled: true },
      allocatedPorts,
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

    const prefer = preferredSni443ListenPort(pairId, "vision");
    const usedExit = loadUsedPortKeys(db, exitProfileId);
    if (!usedExit.has(`tcp:${prefer}`)) {
      db.query(
        `INSERT INTO host_port_allocations
          (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
         VALUES (?, NULL, NULL, 'exit', 'tcp', 'loopback', ?, 'vision_blocker')`,
      ).run(exitProfileId, prefer);
    }

    config = ensureSni443SingboxListenPorts(db, {
      pairId,
      entryProfileId,
      exitProfileId,
      config,
      allocatedSnis,
    });

    const exitVision = config.allocatedPorts?.exit[sni443AllocationPurposeKey("vision")]?.port;
    expect(exitVision).toBeDefined();
    expect(exitVision).not.toBe(prefer);
    if (!usedExit.has(`tcp:${prefer}`)) {
      expect(config.allocatedPorts?.entry[sni443AllocationPurposeKey("vision")]?.port).toBe(prefer);
    }

    const legacy = legacyDirectRealitySni(base, "vision");
    expect(allocatedSnis.vision).not.toBe(legacy);

    const dockerConfig = relayPairConfigSchema.parse({
      ...config,
      relayE2eDockerMode: true,
    });
    const secrets = await generateRelayPairSecrets();
    const ctx = buildRelayRenderContext({
      pairId,
      entryProfileId,
      exitProfileId,
      config: dockerConfig,
    });
    const serverToml =
      renderEntryRelayFiles(dockerConfig, secrets, undefined, undefined, ctx, {
        pairId,
        entryProfileId,
        exitProfileId,
      }).files["/etc/vpn-relay/rathole-server.toml"];
    const clientToml =
      renderExitRelayFiles(dockerConfig, secrets, undefined, ctx, {
        pairId,
        entryProfileId,
        exitProfileId,
      }).files["/etc/vpn-relay/rathole-client.v4.toml"];
    expect(serverToml).toContain("[server.services.vision_sni443]");
    expect(clientToml).toContain("[client.services.vision_sni443]");
  });
});