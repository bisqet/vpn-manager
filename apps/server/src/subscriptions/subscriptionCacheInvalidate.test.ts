import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openTestDatabase } from "../db/testDatabase";
import { DEFAULT_TEST_MASTER_KEY, seedVpnUser } from "../testHelpers/protectedSeed";
import { setPanelRole } from "../panel/controlPlaneDb";
import {
  afterSubscriptionCacheMutation,
  afterSubscriptionCacheTrafficMutation,
  resetSubscriptionCacheInvalidationForTests,
} from "./subscriptionCacheInvalidate";
import { readSubscriptionCacheGeneration } from "./subscriptionCacheGeneration";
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

  test("traffic debounce fires once trailing after a burst", async () => {
    root = mkdtempSync(join(tmpdir(), "subcache-traffic-debounce-"));
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = root;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TRAFFIC_DEBOUNCE_SEC = "1";
    const db = openTestDatabase();
    seedVpnUser(db, { id: "u2", name: "U2", subscriptionToken: "tok-traffic-debounce-xyz" });
    resetSubscriptionCacheInvalidationForTests();
    expect(readSubscriptionCacheGeneration(root)).toBe(0);

    afterSubscriptionCacheTrafficMutation(db, DEFAULT_TEST_MASTER_KEY, true);
    afterSubscriptionCacheTrafficMutation(db, DEFAULT_TEST_MASTER_KEY, true);
    afterSubscriptionCacheTrafficMutation(db, DEFAULT_TEST_MASTER_KEY, true);
    expect(readSubscriptionCacheGeneration(root)).toBe(0);

    await Bun.sleep(1_200);
    await new Promise((r) => setTimeout(r, 200));
    expect(readSubscriptionCacheGeneration(root)).toBe(1);
    delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TRAFFIC_DEBOUNCE_SEC;
  });
});