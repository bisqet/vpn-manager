import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_COOKIE } from "../auth/cookie";
import { backfillVpnUsersFromRelaySubscribers } from "../db/migrateVpnUsers";
import { migrateTestDatabase } from "../db/testDatabase";
import type { Env } from "../env";
import { createApp } from "../index";
import { DEFAULT_TEST_SECURITY } from "../security/config";
import { seedRelaySubscriber } from "../testHelpers/protectedSeed";
import { seedTestSession } from "../testHelpers/session";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(9),
};

const authHeaders = {
  "Content-Type": "application/json",
  Cookie: `${SESSION_COOKIE}=session-token`,
};

describe("global vpn users and unified multi-chain subscriptions", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, env.masterKey);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
  });

  function seedProfile(label: string, host: string) {
    const res = db
      .query(
        `INSERT INTO vpn_profiles (
          label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(label, host, 22, "root", new Uint8Array([1]), new Uint8Array([2]));
    return Number(res.lastInsertRowid);
  }

  async function createChainWithRelay(
    app: ReturnType<typeof createApp>,
    name: string,
    entryHost: string,
    exitLabel: string,
    exitHost: string,
  ): Promise<{ chainId: number; relayPairId: number }> {
    const entryId = seedProfile(`${name}-entry`, entryHost);
    const exitId = seedProfile(exitLabel, exitHost);
    const chainRes = await app.request("/api/chains", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name, vpnProfileIds: [entryId, exitId] }),
    });
    expect(chainRes.status).toBe(201);
    const chain = (await chainRes.json()) as { id: number };

    const relayRes = await app.request(`/api/chains/${chain.id}/relay`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(relayRes.status).toBe(201);
    const relay = (await relayRes.json()) as { relayPairId: number };
    return { chainId: chain.id, relayPairId: relay.relayPairId };
  }

  test("unauthenticated /api/users returns 401 and /users SPA redirects 302 to /login", async () => {
    const staticDir = mkdtempSync(join(tmpdir(), "vpn-mgr-users-spa-"));
    writeFileSync(join(staticDir, "index.html"), "<html><head></head><body>SPA</body></html>");
    const app = createApp(
      db,
      { ...env, staticDir },
      { security: { ...DEFAULT_TEST_SECURITY, webBasePathSlug: "secret-slug" } },
    );

    const apiRes = await app.request("/secret-slug/api/users");
    expect(apiRes.status).toBe(401);

    const postRes = await app.request("/secret-slug/api/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "unauth" }),
    });
    expect(postRes.status).toBe(401);

    const spaRes = await app.request("/secret-slug/users");
    expect(spaRes.status).toBe(302);
    expect(spaRes.headers.get("location")).toBe("/secret-slug/login");
  });

  test("idempotent backfill migrates existing relay_subscribers preserving token", async () => {
    const app = createApp(db, env);
    const { chainId, relayPairId } = await createChainWithRelay(
      app,
      "Moscow to DE",
      "198.51.100.10",
      "de-frankfurt",
      "203.0.113.20",
    );

    const legacyToken = "11111111-2222-4333-8444-555555555555";
    seedRelaySubscriber(db, {
      relayPairId,
      displayName: "legacy-user",
      token: legacyToken,
      linksB64Lines: "",
    });

    backfillVpnUsersFromRelaySubscribers(db);
    backfillVpnUsersFromRelaySubscribers(db);

    const usersRes = await app.request("/api/users", { headers: authHeaders });
    expect(usersRes.status).toBe(200);
    const body = (await usersRes.json()) as {
      users: { id: string; name: string; chainIds: number[]; subscriptionPath: string; enabled: boolean }[];
    };
    expect(body.users).toHaveLength(1);
    expect(body.users[0]!.name).toBe("legacy-user");
    expect(body.users[0]!.enabled).toBe(true);
    expect(body.users[0]!.chainIds).toEqual([chainId]);
    expect(body.users[0]!.subscriptionPath).toBe(`/sub/${legacyToken}`);

    // Public /sub/<legacyToken> works without auth
    const subRes = await app.request(`/sub/${legacyToken}?format=raw`);
    expect(subRes.status).toBe(200);
    const raw = await subRes.text();
    expect(raw).toContain("hysteria2://");
    expect(raw).toContain("tuic://");
    expect(raw).toContain("vless://");
  });

  test("CRUD + multi-chain access + all 4 unified subscription formats with unique names", async () => {
    const app = createApp(db, env);
    const chain1 = await createChainWithRelay(
      app,
      "DE Frankfurt",
      "198.51.100.11",
      "de-frankfurt",
      "203.0.113.21",
    );
    const chain2 = await createChainWithRelay(
      app,
      "NL Amsterdam",
      "198.51.100.12",
      "nl-amsterdam",
      "203.0.113.22",
    );

    // Create user with chain1
    const createRes = await app.request("/api/users", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Alice", chainIds: [chain1.chainId] }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      user: { id: string; name: string; chainIds: number[]; subscriptionPath: string; subscriptionUrl: string };
      syncResults: { chainId: number; status: string }[];
    };
    expect(created.user.name).toBe("Alice");
    expect(created.user.chainIds).toEqual([chain1.chainId]);
    expect(created.syncResults[0]?.status).toBe("pending_apply");

    // Grant access to chain2 as well
    const patchAddRes = await app.request(`/api/users/${created.user.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ chainIds: [chain1.chainId, chain2.chainId] }),
    });
    expect(patchAddRes.status).toBe(200);
    const patched = (await patchAddRes.json()) as {
      user: { chainIds: number[]; subscriptionPath: string };
      syncScheduled?: boolean;
    };
    expect(patched.user.chainIds).toEqual([chain1.chainId, chain2.chainId]);
    expect(patched.syncScheduled).toBe(false);

    const subPath = patched.user.subscriptionPath;

    // 1. Raw format: 16 profiles (8 per chain without verified sidecarTls)
    const rawRes = await app.request(`${subPath}?format=raw`);
    expect(rawRes.status).toBe(200);
    const rawLines = (await rawRes.text()).trim().split("\n").filter(Boolean);
    expect(rawLines).toHaveLength(16);
    expect(rawLines.some((l) => l.includes("de-frankfurt"))).toBe(true);
    expect(rawLines.some((l) => l.includes("nl-amsterdam"))).toBe(true);

    // 2. Base64 format (default)
    const b64Res = await app.request(subPath);
    expect(b64Res.status).toBe(200);
    const decoded = Buffer.from((await b64Res.text()).trim(), "base64").toString("utf8").trim().split("\n");
    expect(decoded).toHaveLength(16);

    // 3. Clash format (via UA and via ?format=clash): 10 unique proxy names (5 per chain)
    const clashRes = await app.request(subPath, {
      headers: { "User-Agent": "ClashMeta/1.18" },
    });
    expect(clashRes.status).toBe(200);
    const clashDoc = JSON.parse(await clashRes.text()) as {
      proxies: { name: string }[];
      "proxy-groups": { name: string; proxies: string[] }[];
    };
    expect(clashDoc.proxies).toHaveLength(10);
    const clashNames = clashDoc.proxies.map((p) => p.name);
    expect(new Set(clashNames).size).toBe(10);
    expect(clashDoc["proxy-groups"][0]?.name).toBe("select");
    expect(clashDoc["proxy-groups"][0]?.proxies).toEqual(["auto", ...clashNames]);
    expect(clashDoc["proxy-groups"][1]?.name).toBe("auto");
    expect(clashDoc["proxy-groups"][1]?.proxies).toEqual(clashNames);

    // 4. Sing-box format: 6 unique proxy outbound tags + direct + auto
    const sbRes = await app.request(`${subPath}?format=singbox`);
    expect(sbRes.status).toBe(200);
    const sbDoc = JSON.parse(await sbRes.text()) as {
      dns: { servers: Record<string, unknown>[] };
      outbounds: {
        tag: string;
        type: string;
        outbounds?: string[];
        interval?: string;
        tolerance?: number;
        interrupt_exist_connections?: boolean;
      }[];
    };
    expect(sbDoc.dns.servers[0]).toEqual({ tag: "local", address: "1.1.1.1" });
    const sbTags = sbDoc.outbounds.map((o) => o.tag);
    expect(new Set(sbTags).size).toBe(sbTags.length);
    const sbAuto = sbDoc.outbounds.find((o) => o.tag === "auto");
    expect(sbAuto?.outbounds).toHaveLength(10);
    expect(sbAuto?.interval).toBe("3m");
    expect(sbAuto?.tolerance).toBe(150);
    expect(sbAuto?.interrupt_exist_connections).toBe(false);

    // 5. Xray JSON format (via Happ UA): 6 unique proxy outbound tags
    const xrayRes = await app.request(subPath, {
      headers: { "User-Agent": "Happ/2.0" },
    });
    expect(xrayRes.status).toBe(200);
    const xrayArr = JSON.parse(await xrayRes.text()) as {
      outbounds: { tag: string }[];
      routing: { balancers: { selector: string[] }[] };
    }[];
    const xrayTags = xrayArr[0]!.outbounds.map((o) => o.tag);
    expect(new Set(xrayTags).size).toBe(xrayTags.length);
    expect(xrayArr[0]!.routing.balancers[0]!.selector).toHaveLength(14);

    // Revoke chain2 -> drops to 3 profiles and cleans up relay_subscribers on chain2
    const revokeRes = await app.request(`/api/users/${created.user.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ chainIds: [chain1.chainId] }),
    });
    expect(revokeRes.status).toBe(200);
    const afterRevokeRaw = await (await app.request(`${subPath}?format=raw`)).text();
    expect(afterRevokeRaw.trim().split("\n").filter(Boolean)).toHaveLength(8);
    const chain2Subs = db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM relay_subscribers WHERE relay_pair_id = ?",
      )
      .get(chain2.relayPairId)!;
    expect(chain2Subs.count).toBe(0);

    // Disable user -> /sub/<token> returns 404
    const disableRes = await app.request(`/api/users/${created.user.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect((await app.request(subPath)).status).toBe(404);

    // Re-enable + rotate token -> old token 404, new token 200
    await app.request(`/api/users/${created.user.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    const rotateRes = await app.request(`/api/users/${created.user.id}/rotate-token`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { user: { subscriptionPath: string } };
    expect(rotated.user.subscriptionPath).not.toBe(subPath);
    expect((await app.request(subPath)).status).toBe(404);
    expect((await app.request(rotated.user.subscriptionPath)).status).toBe(200);

    // Sync endpoint
    const syncRes = await app.request(`/api/users/${created.user.id}/sync`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { ok: boolean; syncResults: unknown[] };
    expect(syncBody.ok).toBe(true);
    expect(syncBody.syncResults).toHaveLength(1);

    // Delete user -> cleans up relay_subscribers and subscription returns 404
    const delRes = await app.request(`/api/users/${created.user.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect((await app.request(rotated.user.subscriptionPath)).status).toBe(404);
    const remainingSubs = db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM relay_subscribers")
      .get()!;
    expect(remainingSubs.count).toBe(0);
  });
});

describe("custom subscriptionBaseUrl", () => {
  test("uses configured subscriptionBaseUrl and serves root /sub/<token> even when webBasePathSlug is set", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTestDatabase(db, env.masterKey);
    const { patchAppSettings } = await import("../db/appSettings");
    const { DEFAULT_TEST_SECURITY } = await import("../security/config");
    const { SESSION_COOKIE } = await import("../auth/cookie");

    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
    seedTestSession(db, { token: "sess-sub-base", userId: 1, expiresAt: Date.now() + 60_000 });
    patchAppSettings(db, { subscriptionBaseUrl: "https://sub.example.test" });

    const app = createApp(
      db,
      { port: 3000, databasePath: ":memory:", masterKey: new Uint8Array(32).fill(7) },
      { security: { ...DEFAULT_TEST_SECURITY, webBasePathSlug: "secret-panel" } },
    );

    const createRes = await app.request("/secret-panel/api/users", {
      method: "POST",
      headers: {
        Cookie: `${SESSION_COOKIE}=sess-sub-base`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Bob", chainIds: [] }),
    });
    expect(createRes.status).toBe(201);
    const body = (await createRes.json()) as {
      user: { subscriptionPath: string; subscriptionUrl: string; subscriptionBaseConfigured: boolean };
    };
    expect(body.user.subscriptionBaseConfigured).toBe(true);
    expect(body.user.subscriptionPath.startsWith("/sub/")).toBe(true);
    expect(body.user.subscriptionUrl).toBe(`https://sub.example.test${body.user.subscriptionPath}`);

    // Root /sub/<token> works even though admin panel is under /secret-panel
    const subRes = await app.request(body.user.subscriptionPath);
    expect(subRes.status).toBe(200);
    // Root /api still returns 404
    expect((await app.request("/api/users")).status).toBe(404);
  });
});
