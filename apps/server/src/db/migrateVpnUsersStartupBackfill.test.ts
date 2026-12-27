import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Buffer } from "node:buffer";
import { migrateTestDatabase, testMasterKey } from "./testDatabase";
import { finalizeDatabaseSecrets } from "./migrateSecretFields";
import { createApp } from "../index";
import { seedRelaySubscriber } from "../testHelpers/protectedSeed";

describe("finalizeDatabaseSecrets backfill", () => {
  test("unlinked subscriber /sub/:token works after startup without /api/users", async () => {
    const masterKey = testMasterKey();
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, masterKey);

    db.exec(`
      INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
      VALUES (10, 'entry', '198.51.100.10', 22, 'root', x'00', x'00', 'working'),
             (11, 'exit', '203.0.113.20', 22, 'root', x'00', x'00', 'working');
      INSERT INTO chains (id, name) VALUES (1, 'e2e-chain');
      INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (1, 0, 10), (1, 1, 11);
      INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, apply_status)
      VALUES (1, 'pair', 10, 11, '{}', 'applied');
    `);

    const legacyToken = "11111111-2222-4333-8444-555555555555";
    const linksB64 = Buffer.from(
      "vless://example@203.0.113.20:443?encryption=none#e2e\n",
    ).toString("base64");
    seedRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "legacy-user",
      token: legacyToken,
      linksB64Lines: linksB64,
    });

    finalizeDatabaseSecrets(db, masterKey);

    const app = createApp(db, { masterKey, staticDir: null, databasePath: ":memory:" });
    const subRes = await app.request(`/sub/${legacyToken}?format=raw`);
    expect(subRes.status).toBe(200);
    const raw = await subRes.text();
    expect(raw).toContain("vless://");
  });
});