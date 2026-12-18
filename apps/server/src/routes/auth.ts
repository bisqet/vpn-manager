import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { SESSION_COOKIE } from "../auth/cookie";
import { hashPassword, verifyPassword } from "../auth/password";
import { createSession, deleteSession, getSessionUserId } from "../auth/session";
import { isTotpEnabled, verifyUserTotpCode } from "../db/totpSettings";
import type { ResolvedSecurityConfig } from "../security/config";
import { getClientIp } from "../security/clientIp";
import { resolveCookieSecure } from "../security/cookieSecure";
import {
  checkLoginRateLimit,
  recordLoginAudit,
} from "../security/loginProtection";

type UserRow = {
  id: number;
  username: string;
  password_hash: string;
};

type MeRow = {
  id: number;
  username: string;
};

const INVALID_CREDENTIALS = "Invalid username or password";

let dummyPasswordHash: string | null = null;

async function constantTimeInvalidPasswordCheck(): Promise<void> {
  if (!dummyPasswordHash) {
    dummyPasswordHash = await hashPassword("__vpn_manager_timing_dummy__");
  }
  await verifyPassword("__wrong_password__", dummyPasswordHash);
}

export type AuthRouteDeps = {
  masterKey: Uint8Array;
  security: ResolvedSecurityConfig;
};

export function authRoutes(db: Database, deps: AuthRouteDeps) {
  const app = new Hono();
  const { security, masterKey } = deps;

  app.get("/capabilities", (c) => {
    return c.json({ totpRequired: isTotpEnabled(db) });
  });

  app.post("/login", async (c) => {
    const ip = getClientIp(c.req.raw.headers, security.trustProxy);
    let body: { username?: unknown; password?: unknown; totpCode?: unknown };

    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: INVALID_CREDENTIALS }, 401);
    }

    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const totpCode = typeof body.totpCode === "string" ? body.totpCode : "";

    const block = checkLoginRateLimit(db, ip, username);
    if (block.blocked) {
      const retry = block.retryAfterSec ?? 900;
      c.header("Retry-After", String(retry));
      return c.json({ error: "Too many login attempts. Try again later." }, 429);
    }

    const user = db
      .query<UserRow, [string]>("SELECT id, username, password_hash FROM users WHERE username = ?")
      .get(username);

    let isValid = false;
    if (user) {
      isValid = await verifyPassword(password, user.password_hash);
    } else {
      await constantTimeInvalidPasswordCheck();
    }

    if (!user || !isValid) {
      recordLoginAudit(db, { ip, username: username || "(unknown)", outcome: "failure", reason: "bad_credentials" });
      return c.json({ error: INVALID_CREDENTIALS }, 401);
    }

    if (isTotpEnabled(db)) {
      if (!totpCode.trim()) {
        recordLoginAudit(db, { ip, username, outcome: "failure", reason: "totp_required" });
        return c.json({ error: INVALID_CREDENTIALS, totpRequired: true }, 401);
      }
      const totpOk = await verifyUserTotpCode(db, masterKey, totpCode);
      if (!totpOk) {
        recordLoginAudit(db, { ip, username, outcome: "failure", reason: "bad_totp" });
        return c.json({ error: INVALID_CREDENTIALS }, 401);
      }
    }

    recordLoginAudit(db, { ip, username, outcome: "success", reason: "ok" });

    const { token, expiresAt } = createSession(db, user.id);
    const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));

    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      secure: resolveCookieSecure(c, {
        isProduction: security.isProduction,
        trustProxy: security.trustProxy,
      }),
      path: security.cookiePath,
      maxAge,
    });

    return c.json({ user: { id: user.id, username: user.username } });
  });

  app.post("/logout", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) {
      deleteSession(db, token);
    }

    deleteCookie(c, SESSION_COOKIE, { path: security.cookiePath });
    return c.json({ ok: true });
  });

  app.get("/me", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const userId = getSessionUserId(db, token);
    if (userId === null) {
      return c.json({ user: null });
    }

    const user = db.query<MeRow, [number]>("SELECT id, username FROM users WHERE id = ?").get(userId);
    if (!user) {
      return c.json({ user: null });
    }

    return c.json({ user });
  });

  return app;
}