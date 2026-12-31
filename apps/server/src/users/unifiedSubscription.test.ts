import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createApp } from "../index";
import {
  buildThroneRouteProfile,
  decodeThroneRouteLink,
} from "../relay/throneSubscriptionRouting";
import { SUBSCRIPTION_FORMAT_FILES } from "../relay/subscriptionUa";
import { renderUnifiedUserSubscription } from "./unifiedSubscription";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;

function exampleShareLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const hex = (i + 1).toString(16).padStart(8, "0");
    return `vless://${hex}-bbbb-4ccc-8ddd-eeeeeeeeeeee@example.test:443?type=tcp#node-${i + 1}`;
  });
}

function seedUserWithStoredLinks(db: Database, token: string, lines: string[]) {
  prepareProtectedDb(db, masterKey);
  seedVpnUser(db, { id: "u-stored", name: "Stored User", subscriptionToken: token });
  const linksB64 = Buffer.from(`${lines.join("\n")}\n`, "utf8").toString("base64");
  db.query("INSERT INTO chains (id, name) VALUES (1, 'stored')").run();
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'), (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
  ).run();
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (1, 'pair', 1, 2, '{}', x'00', x'00')`,
  ).run();
  seedRelaySubscriber(db, {
    id: 9,
    relayPairId: 1,
    displayName: "Stored User",
    token,
    linksB64Lines: linksB64,
  });
  db.query(
    `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
     VALUES ('u-stored', 1, 9)`,
  ).run();
  db.query("UPDATE relay_pairs SET secrets_ciphertext = NULL, secrets_nonce = NULL WHERE id = 1").run();
}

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

describe("Throne subscription routing header", () => {
  const token = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

  test("Throne/1.4.1 keeps base64 body unchanged and adds routing header", async () => {
    const db = new Database(":memory:");
    const lines = exampleShareLines(8);
    seedUserWithStoredLinks(db, token, lines);

    const baseline = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "curl/8.0",
    });
    const throne = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "Throne/1.4.1",
    });
    expect(throne).not.toBeNull();
    expect(throne!.format).toBe("b64");
    expect(throne!.body).toBe(baseline!.body);
    expect(throne!.profileCount).toBe(8);
    expect(throne!.headers.Vary).toBe("User-Agent");
    expect(throne!.headers["Cache-Control"]).toBe("no-store");
    const routing = throne!.headers.routing;
    expect(routing).toBeDefined();
    const profile = decodeThroneRouteLink(routing!);
    expect(profile).toEqual(buildThroneRouteProfile());
    expect(profile.rules).toHaveLength(1);
    expect(profile.rules[0]!.ip_is_private).toBe(true);
    expect(profile.default_outbound).toBe("proxy");
    expect(JSON.stringify(profile)).not.toMatch(/token|password|secret/i);
  });

  test("non-Throne clients do not receive routing header", async () => {
    const db = new Database(":memory:");
    seedUserWithStoredLinks(db, token, exampleShareLines(2));
    for (const ua of [
      "nekoray/4",
      "NekoBox/1.3",
      "sing-box/1.8",
      "clash-meta/1.15",
      "Happ/1.0",
      "",
    ]) {
      const result = await renderUnifiedUserSubscription({
        db,
        masterKey,
        token,
        userAgent: ua,
      });
      expect(result!.headers.routing).toBeUndefined();
    }
  });

  test("Throne explicit structured formats keep body and add routing header", async () => {
    const db = new Database(":memory:");
    seedUserWithStoredLinks(db, token, exampleShareLines(2));
    const throneClash = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "Throne/1.4.1",
      formatParam: "clash",
    });
    expect(throneClash!.format).toBe("b64");
    expect(throneClash!.headers.routing).toMatch(/^throne:\/\/route\//);
  });

  test("disabled user returns null without routing header on HTTP route", async () => {
    const db = new Database(":memory:");
    seedUserWithStoredLinks(db, token, exampleShareLines(1));
    db.query("UPDATE vpn_users SET enabled = 0 WHERE id = 'u-stored'").run();
    const app = createApp(db, { masterKey, staticDir: "", databasePath: ":memory:" });
    const res = await app.request(`/sub/${token}`, {
      headers: { "User-Agent": "Throne/1.4.1" },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("routing")).toBeNull();
  });

  test("format=throne-routing returns native JSON for any UA", async () => {
    const db = new Database(":memory:");
    seedUserWithStoredLinks(db, token, exampleShareLines(3));
    const result = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "curl/8",
      formatParam: "throne-routing",
    });
    expect(result!.format).toBe("throne-routing");
    expect(result!.headers.routing).toBeUndefined();
    expect(JSON.parse(result!.body)).toEqual(buildThroneRouteProfile());
  });

  test("public /sub route forwards routing header for Throne", async () => {
    const db = new Database(":memory:");
    seedUserWithStoredLinks(db, token, exampleShareLines(2));
    const app = createApp(db, { masterKey, staticDir: "", databasePath: ":memory:" });
    const res = await app.request(`/sub/${token}`, {
      headers: { "User-Agent": "Throne/1.4.1" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("vary")).toContain("User-Agent");
    expect(res.headers.get("routing")).toMatch(/^throne:\/\/route\//);
  });
});