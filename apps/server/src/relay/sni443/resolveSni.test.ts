import { describe, expect, test } from "bun:test";
import { openTestDatabase, testMasterKey } from "../../db/testDatabase";
import { encryptVpnPassword } from "../../crypto/vpnSecret";
import { relayPairConfigSchema } from "../types";
import { withDefaultRelayConfig } from "../defaults";
import { upsertPairSniAllocation } from "./hostSni443Db";
import { allocatedRealitySniOptional } from "./resolveSni";

describe("allocatedRealitySniOptional", () => {
  test("DB row wins over stale config.sni443.allocated cache", async () => {
    const db = openTestDatabase();
    const masterKey = testMasterKey();
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    const entryProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('entry', '203.0.113.5', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const exitProfileId = db
      .query<{ id: number }, [Uint8Array, Uint8Array]>(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES ('exit', '203.0.113.6', 22, 'root', ?, ?) RETURNING id`,
      )
      .get(sshEnc.ciphertext, sshEnc.nonce)!.id;
    const pairId = 7;
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status, secrets_ciphertext, secrets_nonce)
       VALUES (?, 'p', ?, ?, '{}', 'draft', x'00', x'00')`,
    ).run(pairId, entryProfileId, exitProfileId);

    const base = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.test" },
    });
    const config = relayPairConfigSchema.parse({
      ...base,
      sni443: {
        enabled: true,
        allocated: { vision: "stale-from-config-cache.test" },
      },
    });
    upsertPairSniAllocation(db, {
      entryProfileId,
      pairId,
      purpose: "vision",
      sni: "from-db-authoritative.test",
    });

    expect(allocatedRealitySniOptional(config, "vision", undefined, db, pairId)).toBe(
      "from-db-authoritative.test",
    );
  });
});