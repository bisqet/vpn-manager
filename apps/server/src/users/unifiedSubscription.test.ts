import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SUBSCRIPTION_FORMAT_FILES } from "../relay/subscriptionUa";
import { renderUnifiedUserSubscription } from "./unifiedSubscription";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;

function seedUserWithoutRelayProfiles(db: Database, token: string) {
  prepareProtectedDb(db, masterKey);
  seedVpnUser(db, { id: "u-test", name: "Test User", subscriptionToken: token });
  db.query("INSERT INTO chains (id, name) VALUES (1, 'Lonely chain')").run();
  db.query(
    `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
     VALUES ('u-test', 1, NULL)`,
  ).run();
}

describe("renderUnifiedUserSubscription empty proxy fallback", () => {
  const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  for (const formatParam of ["json", "clash", "singbox", "hiddify"] as const) {
    test(`format ${formatParam} returns b64 link list when there are no proxies`, async () => {
      const db = new Database(":memory:");
      seedUserWithoutRelayProfiles(db, token);
      const result = await renderUnifiedUserSubscription({
        db,
        masterKey,
        token,
        formatParam,
      });
      expect(result).not.toBeNull();
      expect(result!.format).toBe("b64");
      expect(result!.contentType).toBe(SUBSCRIPTION_FORMAT_FILES.b64.contentType);
      expect(result!.body).toBe("");
    });
  }

  test("uses stored sub_links_b64_lines when relay bundle is unavailable", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    const shareLine = "vless://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee@example.test:443?type=tcp#test";
    const linksB64 = Buffer.from(shareLine, "utf8").toString("base64");
    seedVpnUser(db, { id: "u-links", name: "Links User", subscriptionToken: token });
    db.query("INSERT INTO chains (id, name) VALUES (1, 'Stored links')").run();
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'), (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
    ).run();
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'pair', 1, 2, '{}', x'00', x'00')`,
    ).run();
    seedRelaySubscriber(db, {
      id: 5,
      relayPairId: 1,
      displayName: "Links User",
      token,
      linksB64Lines: linksB64,
    });
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
       VALUES ('u-links', 1, 5)`,
    ).run();
    db.query("UPDATE relay_pairs SET secrets_ciphertext = NULL, secrets_nonce = NULL WHERE id = 1").run();

    const result = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      formatParam: "json",
    });
    expect(result!.format).toBe("b64");
    expect(result!.profileCount).toBe(1);
    const decoded = Buffer.from(result!.body.trim(), "base64").toString("utf8");
    expect(decoded).toContain(shareLine);
  });
});