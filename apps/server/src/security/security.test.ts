import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashPassword, verifyPassword } from "../auth/password";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { putTestAppSettings } from "../db/appSettings";
import { createApp } from "../index";
import type { ResolvedSecurityConfig } from "./config";
import { DEFAULT_TEST_SECURITY } from "./config";
import { totpCode, verifyTotpCode } from "./totp";
import { ipMatchesAllowlist } from "./ipAllowlist";
import { checkLoginRateLimit, recordLoginAudit } from "./loginProtection";

const masterKey = new Uint8Array(32).fill(7);

function baseSecurity(overrides: Partial<ResolvedSecurityConfig> = {}): ResolvedSecurityConfig {
  return { ...DEFAULT_TEST_SECURITY, ...overrides };
}

function makeApp(db: Database, security?: Partial<ResolvedSecurityConfig>) {
  return createApp(
    db,
    { masterKey, databasePath: ":memory:" },
    { security: baseSecurity(security) },
  );
}

async function seedUser(db: Database, username: string, password: string) {
  const passwordHash = await hashPassword(password);
  db.run("INSERT INTO users (username, password_hash) VALUES (?, ?)", [username, passwordHash]);
}

describe("security hardening", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    putTestAppSettings(db, {
      acmeEmail: "",
      vpnSshEnabled: false,
      sshKnownHostsFile: null,
    });
  });

  test("webBasePath mounts API under secret prefix and silences root", async () => {
    const app = makeApp(db, { webBasePathSlug: "secretroute", webBasePathPrefix: "/secretroute", cookiePath: "/secretroute/" });
    const root = await app.request("http://127.0.0.1/api/auth/capabilities");
    expect(root.status).toBe(404);
    expect(await root.text()).toBe("Not Found");
    const ok = await app.request("http://127.0.0.1/secretroute/api/auth/capabilities");
    expect(ok.status).toBe(200);
  });

  test("security headers are present on responses", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/auth/capabilities");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });

  test("CSRF rejects cross-origin POST in production", async () => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const app = makeApp(db, { isProduction: true });
    await seedUser(db, "alice", "password");
    const res = await app.request("http://127.0.0.1/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Host: "127.0.0.1",
      },
      body: JSON.stringify({ username: "alice", password: "password" }),
    });
    process.env.NODE_ENV = prior;
    expect(res.status).toBe(403);
  });

  test("login rate limit returns 429 with Retry-After", async () => {
    const app = makeApp(db);
    await seedUser(db, "bob", "password");
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      recordLoginAudit(db, {
        ip: "203.0.113.50",
        username: "bob",
        outcome: "failure",
        reason: "bad_credentials",
        createdAtMs: now - 1000,
      });
    }
    const block = checkLoginRateLimit(db, "203.0.113.50", "bob", now);
    expect(block.blocked).toBe(true);
    const res = await app.request("http://127.0.0.1/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:3000",
        Host: "127.0.0.1:3000",
        "X-Forwarded-For": "203.0.113.50",
      },
      body: JSON.stringify({ username: "bob", password: "wrong" }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  test("successful login sets Strict session cookie scoped to base path", async () => {
    const app = makeApp(db, { webBasePathSlug: "abc", webBasePathPrefix: "/abc", cookiePath: "/abc/" });
    await seedUser(db, "carol", "s3cret");
    const res = await app.request("http://127.0.0.1/abc/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:3000",
        Host: "127.0.0.1:3000",
      },
      body: JSON.stringify({ username: "carol", password: "s3cret" }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/abc/");
  });

  test("IP allowlist silent 404 for blocked client", async () => {
    const app = makeApp(db, { ipAllowlist: ["198.51.100.0/24"] });
    const res = await app.request("http://127.0.0.1/api/auth/capabilities", {
      headers: { "X-Forwarded-For": "203.0.113.1" },
    });
    expect(res.status).toBe(404);
    expect(ipMatchesAllowlist("198.51.100.10", ["198.51.100.0/24"])).toBe(true);
  });

  test("webBasePath serves SPA and assets only under prefix", async () => {
    const slug = "secret1234567890";
    const tmp = join(process.cwd(), ".tmp-security-spa-base-test");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "assets"), { recursive: true });
    writeFileSync(
      join(tmp, "index.html"),
      '<!doctype html><html><head><meta charset="utf-8" /><script src="./assets/app.js"></script><link rel="stylesheet" href="./assets/app.css" /></head><body>spa</body></html>',
    );
    writeFileSync(join(tmp, "assets", "app.js"), "console.log('ok');");
    writeFileSync(join(tmp, "assets", "app.css"), "body { color: red; }");
    const app = createApp(
      db,
      { masterKey, staticDir: tmp, databasePath: ":memory:" },
      {
        security: baseSecurity({
          webBasePathSlug: slug,
          webBasePathPrefix: `/${slug}`,
          cookiePath: `/${slug}/`,
        }),
      },
    );
    try {
      const noSlash = await app.request(`http://127.0.0.1/${slug}`);
      expect(noSlash.status).toBe(308);
      expect(noSlash.headers.get("location")).toBe(`/${slug}/`);

      // Unauthenticated protected SPA routes redirect to login
      for (const protectedPath of ["/", "/index.html", "/vpns", "/relays", "/chains", "/profiles", "/routing", "/import", "/export", "/settings"]) {
        const res = await app.request(`http://127.0.0.1/${slug}${protectedPath}`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(`/${slug}/login`);
      }

      // Login page is publicly accessible with injected base path
      const loginPage = await app.request(`http://127.0.0.1/${slug}/login`);
      expect(loginPage.status).toBe(200);
      const loginHtml = await loginPage.text();
      expect(loginHtml).toContain(`<base href="/${slug}/">`);
      expect(loginHtml).toContain(`window.__VPN_MANAGER_BASE_PATH__="/${slug}"`);
      const basePos = loginHtml.indexOf(`<base href="/${slug}/">`);
      const scriptPos = loginHtml.indexOf("./assets/app.js");
      expect(basePos).toBeLessThan(scriptPos);

      // Authenticated session can access home and deep SPA routes
      await seedUser(db, "spauser", "password123");
      const userRow = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?").get("spauser")!;
      db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(
        "spa-session-token",
        userRow.id,
        Date.now() + 60_000,
      );
      const authHeaders = { Cookie: `${SESSION_COOKIE}=spa-session-token` };

      const home = await app.request(`http://127.0.0.1/${slug}/`, { headers: authHeaders });
      expect(home.status).toBe(200);
      const homeHtml = await home.text();
      expect(homeHtml).toContain(`<base href="/${slug}/">`);
      expect(homeHtml).toContain(`window.__VPN_MANAGER_BASE_PATH__="/${slug}"`);

      const deep = await app.request(`http://127.0.0.1/${slug}/vpns`, { headers: authHeaders });
      expect(deep.status).toBe(200);
      expect(await deep.text()).toContain(`window.__VPN_MANAGER_BASE_PATH__="/${slug}"`);

      const js = await app.request(`http://127.0.0.1/${slug}/assets/app.js`);
      expect(js.status).toBe(200);
      expect(await js.text()).toBe("console.log('ok');");

      for (const path of ["/assets/app.js", "/vpns", "/", "/api/auth/me"]) {
        const res = await app.request(`http://127.0.0.1${path}`);
        expect(res.status).toBe(404);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("static path traversal is rejected", async () => {
    const tmp = join(process.cwd(), ".tmp-security-static-test");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "index.html"), "<html><head></head><body>ok</body></html>");
    const app = createApp(
      db,
      { masterKey, staticDir: tmp, databasePath: ":memory:" },
      { security: DEFAULT_TEST_SECURITY },
    );
    try {
      const res = await app.request("http://127.0.0.1/../../../etc/passwd");
      expect(res.status).toBe(404);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fail-closed auth blocks all protected API endpoints with and without webBasePath", async () => {
    const protectedEndpoints: Array<[string, RequestInit?]> = [
      ["/api/profiles"],
      ["/api/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      ["/api/chains"],
      ["/api/routing/by-hop/1"],
      ["/api/import/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      ["/api/settings"],
      ["/api/monitoring/status"],
      ["/api/relay-pairs"],
      ["/api/auth/credentials", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
    ];

    // Root mount
    const rootApp = makeApp(db);
    for (const [ep, init] of protectedEndpoints) {
      const res = await rootApp.request(`http://127.0.0.1${ep}`, init);
      expect(res.status).toBe(401);
    }

    // Secret webBasePath mount
    const slug = "secretprefix9999";
    const prefixedApp = makeApp(db, {
      webBasePathSlug: slug,
      webBasePathPrefix: `/${slug}`,
      cookiePath: `/${slug}/`,
    });
    for (const [ep, init] of protectedEndpoints) {
      const res = await prefixedApp.request(`http://127.0.0.1/${slug}${ep}`, init);
      expect(res.status).toBe(401);
    }
  });

  test("root deploy redirects unauthenticated SPA routes to /login while serving /login", async () => {
    const tmp = join(process.cwd(), ".tmp-security-root-spa-test");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "index.html"), "<html><head></head><body>spa</body></html>");
    const app = createApp(
      db,
      { masterKey, staticDir: tmp, databasePath: ":memory:" },
      { security: DEFAULT_TEST_SECURITY },
    );
    try {
      for (const path of ["/", "/vpns", "/chains", "/relays", "/profiles", "/settings"]) {
        const res = await app.request(`http://127.0.0.1${path}`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe("/login");
      }
      const loginRes = await app.request("http://127.0.0.1/login");
      expect(loginRes.status).toBe(200);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("TOTP verify accepts valid windowed code", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const code = totpCode(secret, 1_700_000_000_000);
    expect(verifyTotpCode(secret, code, { timeMs: 1_700_000_000_000 })).toBe(true);
  });
});

describe("login audit via settings API", () => {
  let db: Database;

  beforeEach(async () => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    putTestAppSettings(db, { acmeEmail: "", vpnSshEnabled: false, sshKnownHostsFile: null });
    await seedUser(db, "admin", "pass");
    db.run("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)", [
      "tok",
      Date.now() + 60_000,
    ]);
    recordLoginAudit(db, {
      ip: "203.0.113.1",
      username: "admin",
      outcome: "success",
      reason: "ok",
    });
  });

  test("GET login audit requires auth", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/settings/security/login-audit");
    expect(res.status).toBe(401);
  });

  test("GET login audit returns entries with session", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/settings/security/login-audit", {
      headers: { Cookie: `${SESSION_COOKIE}=tok` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: { username: string }[] };
    expect(body.entries.length).toBeGreaterThan(0);
    expect(body.entries[0]?.username).toBe("admin");
  });
});

const CSRF_HEADERS = {
  "Content-Type": "application/json",
  Origin: "http://127.0.0.1:3000",
  Host: "127.0.0.1:3000",
} as const;

describe("POST /api/auth/credentials", () => {
  let db: Database;

  beforeEach(async () => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    putTestAppSettings(db, { acmeEmail: "", vpnSshEnabled: false, sshKnownHostsFile: null });
    await seedUser(db, "admin", "old-pass-12");
    db.run("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)", [
      "session-old",
      Date.now() + 60_000,
    ]);
    db.run("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)", [
      "session-other",
      Date.now() + 60_000,
    ]);
  });

  test("returns 401 when not authenticated", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/auth/credentials", {
      method: "POST",
      headers: CSRF_HEADERS,
      body: JSON.stringify({ currentPassword: "old-pass-12", newUsername: "operator" }),
    });
    expect(res.status).toBe(401);
  });

  test("returns 401 for wrong current password", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/auth/credentials", {
      method: "POST",
      headers: { ...CSRF_HEADERS, Cookie: `${SESSION_COOKIE}=session-old` },
      body: JSON.stringify({ currentPassword: "wrong-pass", newUsername: "operator" }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Current password");
  });

  test("returns 400 for short new password", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/auth/credentials", {
      method: "POST",
      headers: { ...CSRF_HEADERS, Cookie: `${SESSION_COOKIE}=session-old` },
      body: JSON.stringify({ currentPassword: "old-pass-12", newPassword: "short" }),
    });
    expect(res.status).toBe(400);
  });

  test("changes username and password, rotates sessions, and updates login", async () => {
    const app = makeApp(db);
    const res = await app.request("http://127.0.0.1/api/auth/credentials", {
      method: "POST",
      headers: { ...CSRF_HEADERS, Cookie: `${SESSION_COOKIE}=session-old` },
      body: JSON.stringify({
        currentPassword: "old-pass-12",
        newUsername: "operator",
        newPassword: "new-pass-12",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { username: string } };
    expect(body.user.username).toBe("operator");

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("SameSite=Strict");
    const match = /vm_session=([^;]+)/.exec(setCookie);
    expect(match?.[1]).toBeTruthy();
    const newToken = match![1];

    const oldSession = db
      .query<{ id: string }, [string]>("SELECT id FROM sessions WHERE id = ?")
      .get("session-old");
    expect(oldSession).toBeNull();
    const otherSession = db
      .query<{ id: string }, [string]>("SELECT id FROM sessions WHERE id = ?")
      .get("session-other");
    expect(otherSession).toBeNull();

    const meOld = await app.request("http://127.0.0.1/api/auth/me", {
      headers: { Cookie: `${SESSION_COOKIE}=session-old` },
    });
    const meOldBody = (await meOld.json()) as { user: null };
    expect(meOldBody.user).toBeNull();

    const meNew = await app.request("http://127.0.0.1/api/auth/me", {
      headers: { Cookie: `${SESSION_COOKIE}=${newToken}` },
    });
    const meNewBody = (await meNew.json()) as { user: { username: string } };
    expect(meNewBody.user?.username).toBe("operator");

    const loginOld = await app.request("http://127.0.0.1/api/auth/login", {
      method: "POST",
      headers: CSRF_HEADERS,
      body: JSON.stringify({ username: "admin", password: "old-pass-12" }),
    });
    expect(loginOld.status).toBe(401);

    const loginNew = await app.request("http://127.0.0.1/api/auth/login", {
      method: "POST",
      headers: CSRF_HEADERS,
      body: JSON.stringify({ username: "operator", password: "new-pass-12" }),
    });
    expect(loginNew.status).toBe(200);

    const row = db
      .query<{ password_hash: string }, [string]>("SELECT password_hash FROM users WHERE username = ?")
      .get("operator");
    expect(row).toBeTruthy();
    expect(await verifyPassword("new-pass-12", row!.password_hash)).toBe(true);
  });
});