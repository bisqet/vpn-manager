import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openTestDatabase } from "../db/testDatabase";
import { DEFAULT_TEST_MASTER_KEY, seedVpnUser } from "../testHelpers/protectedSeed";
import { setPanelRole } from "../panel/controlPlaneDb";
import {
  afterSubscriptionCacheMutation,
  resetSubscriptionCacheInvalidationForTests,
} from "./subscriptionCacheInvalidate";
import { subscriptionCacheCurrentLink } from "./subscriptionCache";

describe("subscriptionCacheInvalidate", () => {
  let prevCache: string | undefined;
  let prevDir: string | undefined;
  let root: string;

  beforeAll(() => {
    prevCache = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    prevDir = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
  });

  afterAll(() => {
    if (prevCache === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = prevCache;
    if (prevDir === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = prevDir;
  });

  test("standby skips refresh unless allowStandby", async () => {
    root = mkdtempSync(join(tmpdir(), "subcache-inv-"));
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = root;
    const db = openTestDatabase();
    seedVpnUser(db, { id: "u1", name: "U1", subscriptionToken: "tok-standby-skip-abc" });
    setPanelRole(db, { role: "standby", standbySourceUrl: "https://primary.test/" });
    resetSubscriptionCacheInvalidationForTests();
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED = "0";

    const skipped = await afterSubscriptionCacheMutation(
      db,
      DEFAULT_TEST_MASTER_KEY,
      { root },
      { root },
    );
    expect(skipped).toBeUndefined();
    expect(existsSync(subscriptionCacheCurrentLink(root))).toBe(false);

    const ran = await afterSubscriptionCacheMutation(
      db,
      DEFAULT_TEST_MASTER_KEY,
      { root },
      { root, allowStandby: true },
    );
    expect(ran?.tokenCount).toBe(1);
  });
});