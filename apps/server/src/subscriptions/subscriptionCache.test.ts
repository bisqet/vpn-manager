import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSubscriptionCacheTokenArtifacts,
  pruneOldCacheReleases,
  publishSubscriptionCacheRelease,
  refreshSubscriptionCacheAll,
  removeSubscriptionCacheTokens,
  subscriptionCacheServiceGroupFromEnv,
  subscriptionCacheWritesEnabled,
  writeSubscriptionCacheRelease,
} from "./subscriptionCache";
import { subscriptionCacheTokenDirKey } from "./subscriptionCacheTokenKey";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { buildLiveSubscriptionResponseHeaders } from "./subscriptionCacheHeaders";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;
const token = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function resolveGroupGid(groupName: string): number | null {
  try {
    const proc = Bun.spawnSync(["getent", "group", groupName], { stdout: "pipe", stderr: "ignore" });
    if (proc.exitCode !== 0) return null;
    const parts = new TextDecoder().decode(proc.stdout).trim().split(":");
    const gid = Number.parseInt(parts[2] ?? "", 10);
    return Number.isFinite(gid) ? gid : null;
  } catch {
    return null;
  }
}

describe("subscriptionCache", () => {
  let prevCache: string | undefined;

  beforeAll(() => {
    prevCache = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
  });

  afterAll(() => {
    if (prevCache === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = prevCache;
  });

  test("cache writes are opt-in", () => {
    const prev = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    expect(subscriptionCacheWritesEnabled()).toBe(false);
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
    expect(subscriptionCacheWritesEnabled()).toBe(true);
    if (prev === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = prev;
  });
  test("Throne and Nekoray b64 variants differ (routing header only on Throne)", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u1", name: "Cache User", subscriptionToken: token });
    db.query("INSERT INTO chains (id, name) VALUES (1, 'c1')").run();
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'), (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
    ).run();
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'pair', 1, 2, '{}', NULL, NULL)`,
    ).run();
    const line = "vless://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee@example.test:443?type=tcp#t";
    seedRelaySubscriber(db, {
      id: 5,
      relayPairId: 1,
      displayName: "Cache User",
      token: "subtok0123456789abcd",
      linksB64Lines: Buffer.from(line, "utf8").toString("base64"),
    });
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES ('u1', 1, 5)`,
    ).run();

    const artifacts = await buildSubscriptionCacheTokenArtifacts(db, masterKey, token);
    expect(artifacts).not.toBeNull();
    const throne = artifacts!.variants["b64.throne"];
    const neko = artifacts!.variants.b64;
    expect(throne).toBeDefined();
    expect(neko).toBeDefined();
    expect(throne.headers.routing).toBeDefined();
    expect(neko.headers.routing).toBeUndefined();
    expect(artifacts!.tokenDirKey).toBe(subscriptionCacheTokenDirKey(token));
  });

  test("cached json variant matches live panel response", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u2", name: "Json User", subscriptionToken: token });

    const artifacts = await buildSubscriptionCacheTokenArtifacts(db, masterKey, token);
    const live = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "v2rayN/6.42",
    });
    expect(artifacts!.variants.json.body).toBe(live!.body);
    expect(artifacts!.variants.json.headers).toEqual(buildLiveSubscriptionResponseHeaders(live!));
  });

  test("publish uses hashed token dirs, meta.json, and secure permissions", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u3", name: "Pub User", subscriptionToken: token });
    const root = mkdtempSync(join(tmpdir(), "subcache-test-"));
    const { releaseId } = await refreshSubscriptionCacheAll(db, masterKey, {
      root,
      throwOnError: true,
    });
    expect(releaseId).toMatch(/^\d+-\d+$/);
    const tokenDir = join(root, "current", subscriptionCacheTokenDirKey(token));
    expect(existsSync(tokenDir)).toBe(true);
    expect(existsSync(join(tokenDir, "meta.json"))).toBe(true);
    expect((statSync(tokenDir).mode & 0o777).toString(8)).toBe("750");
    const headersPath = join(tokenDir, "variants", "b64", "headers.json");
    expect((statSync(headersPath).mode & 0o777).toString(8)).toBe("640");
    const variantsRoot = join(tokenDir, "variants");
    expect(existsSync(variantsRoot)).toBe(true);
    expect((statSync(variantsRoot).mode & 0o777).toString(8)).toBe("750");
    const headers = JSON.parse(readFileSync(headersPath, "utf8")) as Record<string, string>;
    expect(headers["Vary"]).toBe("User-Agent");

    const expectedGid = resolveGroupGid(subscriptionCacheServiceGroupFromEnv());
    const pathsToCheck = [
      root,
      join(root, "releases"),
      join(root, "state"),
      join(root, "current"),
      tokenDir,
      variantsRoot,
      join(variantsRoot, "b64"),
      headersPath,
      join(tokenDir, "meta.json"),
    ];
    for (const p of pathsToCheck) {
      expect(existsSync(p)).toBe(true);
      const mode = statSync(p).mode;
      const isDir = statSync(p).isDirectory();
      expect((mode & 0o777).toString(8)).toBe(isDir ? "750" : "640");
      if (expectedGid != null) {
        expect(statSync(p).gid).toBe(expectedGid);
      }
    }
  });

  test("prune never deletes current or previous release", () => {
    const root = mkdtempSync(join(tmpdir(), "subcache-prune-"));
    const releases = join(root, "releases");
    const old = join(releases, "1000-0");
    const r2 = join(releases, "1000-2");
    const r3 = join(releases, "1000-3");
    for (const p of [old, r2, r3]) {
      writeSubscriptionCacheRelease(p, []);
    }
    const state = join(root, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "release-seq"), "3\n");
    writeFileSync(join(state, "previous-release"), `${r2}\n`);
    symlinkSync(r3, join(root, "current"));
    pruneOldCacheReleases(root, 0);
    expect(existsSync(r3)).toBe(true);
    expect(existsSync(r2)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  test("removeSubscriptionCacheTokens drops hashed dir from active release", async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u4", name: "Revoke", subscriptionToken: token });
    const root = mkdtempSync(join(tmpdir(), "subcache-revoke-"));
    await refreshSubscriptionCacheAll(db, masterKey, { root, throwOnError: true });
    const dir = join(root, "current", subscriptionCacheTokenDirKey(token));
    expect(existsSync(dir)).toBe(true);
    removeSubscriptionCacheTokens([token], root);
    expect(existsSync(dir)).toBe(false);
  });
});