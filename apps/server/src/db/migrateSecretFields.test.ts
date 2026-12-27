import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "./migrate";
import { finalizeDatabaseSecrets } from "./migrateSecretFields";
import { findVpnUserIdBySubscriptionToken } from "./vpnUserTokens";
import { hashSessionDbId, getSessionUserId } from "../auth/session";
import { attachFieldCodec } from "./fieldCodec";

const masterKey = new Uint8Array(32).fill(3);

describe("migrateSecretFields", () => {
  test("encrypts legacy plaintext and preserves subscription lookup", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const plainToken = "11111111-2222-3333-4444-555555555555";
    db.query(
      `INSERT INTO vpn_users (id, name, subscription_token, enabled) VALUES ('u1', 'User', ?, 1)`,
    ).run(plainToken);

    finalizeDatabaseSecrets(db, masterKey);

    const fileBytes = Buffer.from(
      (db.query("SELECT subscription_token FROM vpn_users WHERE id = 'u1'").get() as {
        subscription_token: string;
      }).subscription_token,
    );
    expect(fileBytes.includes(Buffer.from(plainToken))).toBe(false);

    attachFieldCodec(db, masterKey);
    expect(findVpnUserIdBySubscriptionToken(db, plainToken)).toBe("u1");
  });

  test("session cookie still works after session id migration", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES ('a', 'h')").run();
    const cookieToken = "test-session-cookie-value";
    const dbId = cookieToken;
    db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)").run(
      dbId,
      Date.now() + 60_000,
    );
    finalizeDatabaseSecrets(db, masterKey);
    const stored = db
      .query<{ id: string }, []>("SELECT id FROM sessions")
      .get()!.id;
    expect(stored).toBe(hashSessionDbId(cookieToken));
    attachFieldCodec(db, masterKey);
    expect(getSessionUserId(db, cookieToken)).toBe(1);
  });

  test("legacy seeded DB has no plaintext secrets in file bytes", () => {
    const dbPath = join("/tmp", `secret-migrate-${Date.now()}.sqlite`);
    const db = new Database(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const secrets = {
      sub: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      links: Buffer.from("vless://example@127.0.0.1:443#t\n").toString("base64"),
      uuid: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff",
      edge: "aabbccddeeff00112233445566778899",
      vlessDec: "mlkem768x25519plus.native.600s.TESTSEGMENT",
    };
    db.exec(`
      INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
      VALUES ('p', '127.0.0.1', 22, 'root', x'00', x'00', 'working');
      INSERT INTO relay_pairs (entry_profile_id, exit_profile_id, name, config_json, apply_status)
      VALUES (1, 1, 'pair', '{}', 'applied');
      INSERT INTO relay_subscribers (relay_pair_id, display_name, token, links_b64_lines, xray_json, singbox_json)
      VALUES (1, 's', '${secrets.sub}', '${secrets.links}', '{"x":1}', '{"y":2}');
      INSERT INTO vpn_profile_mgmt_tunnels (profile_id, mode, enabled, local_port, client_uuid, reverse_domain)
      VALUES (1, 'none', 0, 22100, '${secrets.uuid}', '');
      INSERT INTO cdn_endpoints (
        label, provider, origin_profile_id, delivery_domain, xhttp_path, vlessenc_enabled,
        vlessenc_server_decryption, vlessenc_client_encryption, edge_token_hex, listen_port, service_name, nginx_conf_name
      ) VALUES ('c', 'custom', 1, 'cdn.example.test', '/x', 1, '${secrets.vlessDec}', 'pub', '${secrets.edge}', 28001, 'svc', 'conf');
    `);
    finalizeDatabaseSecrets(db, masterKey);
    const bytes = readFileSync(dbPath);
    for (const [label, needle] of Object.entries(secrets)) {
      expect(bytes.includes(Buffer.from(needle))).toBe(false);
    }
    db.close();
  });
});