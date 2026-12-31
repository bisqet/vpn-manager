import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSubscriptionCacheTokenArtifacts,
  refreshSubscriptionCacheAll,
} from "./subscriptionCache";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { buildLiveSubscriptionResponseHeaders } from "./subscriptionCacheHeaders";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;
const token = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("subscriptionCache", () => {
  test("cached variant matches live panel response for UA formats", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u1", name: "Cache User", subscriptionToken: token });

    const artifacts = await buildSubscriptionCacheTokenArtifacts(db, masterKey, token);
    expect(artifacts).not.toBeNull();

    const live = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "v2rayN/6.42",
    });
    expect(live).not.toBeNull();
    const cached = artifacts!.variants.json;
    expect(cached.body).toBe(live!.body);
    expect(cached.headers).toEqual(buildLiveSubscriptionResponseHeaders(live!));
    expect(cached.headers["Vary"]).toBe("User-Agent");
  });

  test("publish writes headers.json and index for token variants", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u2", name: "Pub User", subscriptionToken: token });
    const root = mkdtempSync(join(tmpdir(), "subcache-test-"));
    const { releaseId } = await refreshSubscriptionCacheAll(db, masterKey, { root });
    expect(releaseId).not.toBe("");
    const headersPath = join(root, "current", token, "variants", "b64", "headers.json");
    const headers = JSON.parse(readFileSync(headersPath, "utf8")) as Record<string, string>;
    expect(headers["Subscription-Userinfo"]).toMatch(/upload=/);
    expect(headers["Vary"]).toBe("User-Agent");
  });
});