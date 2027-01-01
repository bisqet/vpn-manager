import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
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
import {
  bumpSubscriptionCacheGeneration,
  resetSubscriptionCacheGenerationForTests,
} from "./subscriptionCacheGeneration";
import { subscriptionCacheStateDir } from "./subscriptionCache";
import { resetSubscriptionCacheInvalidationForTests } from "./subscriptionCacheInvalidate";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(6),
};

const authHeaders = {
  "Content-Type": "application/json",
  Cookie: `${SESSION_COOKIE}=session-token`,
};

describe("subscription cache generation", () => {
  let cacheRoot: string;
  const tokenA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const userA = "user-a";

  beforeAll(() => {
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
  });

  afterAll(() => {
    delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TEST_BUILD_DELAY_MS;
  });

  test("bump creates state/ via secureDir permissions", () => {
    const root = mkdtempSync(join(tmpdir(), "subcache-gen-state-"));
    resetSubscriptionCacheGenerationForTests(root);
    bumpSubscriptionCacheGeneration(root);
    const state = subscriptionCacheStateDir(root);
    expect(existsSync(state)).toBe(true);
    expect((statSync(state).mode & 0o777).toString(8)).toBe("750");
  });

  test("slow rebuild does not republish revoked token after rotate/disable/delete", async () => {
    cacheRoot = mkdtempSync(join(tmpdir(), "subcache-gen-"));
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = cacheRoot;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TEST_BUILD_DELAY_MS = "80";
    resetSubscriptionCacheGenerationForTests(cacheRoot);
    resetSubscriptionCacheInvalidationForTests();

    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, env.masterKey);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
    seedVpnUser(db, { id: userA, name: "A", subscriptionToken: tokenA });
    seedVpnUser(db, {
      id: "user-b",
      name: "B",
      subscriptionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });

    const app = createApp(db, { ...env, staticDir: "/tmp" }, { security: DEFAULT_TEST_SECURITY });
    const keyA = subscriptionCacheTokenDirKey(tokenA);

    const rebuild = refreshSubscriptionCacheAll(db, env.masterKey, {
      root: cacheRoot,
      throwOnError: true,
    });
    await Bun.sleep(30);
    const disableRes = await app.request(`/api/users/${userA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    await rebuild;

    const releasePath = join(cacheRoot, "current");
    const entries = readdirSync(releasePath);
    expect(entries.some((e) => e === keyA)).toBe(false);
    expect(existsSync(join(releasePath, keyA))).toBe(false);
  });
});