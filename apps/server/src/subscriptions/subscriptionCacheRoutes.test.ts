import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrateTestDatabase } from "../db/testDatabase";
import { createApp } from "../index";
import type { Env } from "../env";
import { DEFAULT_TEST_SECURITY } from "../security/config";
import { seedTestSession } from "../testHelpers/session";
import { seedVpnUser } from "../testHelpers/protectedSeed";
import { refreshSubscriptionCacheAll } from "./subscriptionCache";
import { subscriptionCacheTokenDirKey } from "./subscriptionCacheTokenKey";
import { readdirSync } from "node:fs";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(4),
};

const authHeaders = {
  "Content-Type": "application/json",
  Cookie: `${SESSION_COOKIE}=session-token`,
};

describe("subscription cache route hooks", () => {
  let db: Database;
  let cacheRoot: string;
  const userId = "cache-user";
  const token = "dddddddd-dddd-4ddd-8ddd-eeeeeeeeeeee";

  beforeEach(() => {
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
    cacheRoot = mkdtempSync(join(tmpdir(), "subcache-route-"));
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = cacheRoot;
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, env.masterKey);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
    seedVpnUser(db, { id: userId, name: "Cache", subscriptionToken: token });
  });

  test("disable and rotate revoke cached token dirs synchronously", async () => {
    await refreshSubscriptionCacheAll(db, env.masterKey, { root: cacheRoot, throwOnError: true });
    const tokenDir = join(cacheRoot, "current", subscriptionCacheTokenDirKey(token));
    expect(existsSync(tokenDir)).toBe(true);

    const app = createApp(
      db,
      { ...env, staticDir: "/tmp" },
      { security: DEFAULT_TEST_SECURITY },
    );

    const disableRes = await app.request(`/api/users/${userId}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(existsSync(tokenDir)).toBe(false);

    await app.request(`/api/users/${userId}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    await refreshSubscriptionCacheAll(db, env.masterKey, { root: cacheRoot, throwOnError: true });
    expect(existsSync(tokenDir)).toBe(true);

    const rotateRes = await app.request(`/api/users/${userId}/rotate-token`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rotateRes.status).toBe(200);
    expect(existsSync(tokenDir)).toBe(false);
  });

  test("chain delete clears active cache during slow rebuild", async () => {
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TEST_BUILD_DELAY_MS = "100";
    await refreshSubscriptionCacheAll(db, env.masterKey, { root: cacheRoot, throwOnError: true });
    const app = createApp(db, { ...env, staticDir: "/tmp" }, { security: DEFAULT_TEST_SECURITY });

    db.query("INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES (1, 'p1', 'h', 22, 'root', x'00', x'00')").run();
    db.query("INSERT INTO chains (id, name) VALUES (1, 'c1')").run();
    db.query("INSERT INTO chain_hops (chain_id, vpn_profile_id, position) VALUES (1, 1, 0)").run();

    const rebuild = refreshSubscriptionCacheAll(db, env.masterKey, {
      root: cacheRoot,
      throwOnError: true,
    });
    await Bun.sleep(20);
    const del = await app.request("/api/chains/1", { method: "DELETE", headers: authHeaders });
    expect(del.status).toBe(200);
    const releasePath = join(cacheRoot, "current");
    expect(readdirSync(releasePath).length).toBe(0);
    await rebuild;
    const tokenDirKey = subscriptionCacheTokenDirKey(token);
    expect(readdirSync(releasePath)).toContain(tokenDirKey);
    expect(existsSync(join(releasePath, tokenDirKey))).toBe(true);
    delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TEST_BUILD_DELAY_MS;
  });
});