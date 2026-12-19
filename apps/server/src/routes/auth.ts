import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { SESSION_COOKIE } from "../auth/cookie";
import { hashPassword, verifyPassword } from "../auth/password";
import { requireAuth } from "../middleware/auth";
import {
  createSession,
  deleteSession,
  deleteSessionsForUser,
  getSessionUserId,
} from "../auth/session";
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
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,64}$/;

function parseOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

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

  app.post("/credentials", requireAuth(db), async (c) => {
    const userId = c.get("userId");
    const ip = getClientIp(c.req.raw.headers, security.trustProxy);

    let body: { currentPassword?: unknown; newUsername?: unknown; newPassword?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Request body must be JSON." }, 400);
    }

    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    if (!currentPassword) {
      return c.json({ error: "Current password is required." }, 400);
    }

    const newUsername = parseOptionalTrimmedString(body.newUsername);
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : undefined;

    const user = db
      .query<UserRow, [number]>("SELECT id, username, password_hash FROM users WHERE id = ?")
      .get(userId);
    if (!user) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const usernameChanging = newUsername !== undefined && newUsername !== user.username;
    const passwordChanging = newPassword !== undefined && newPassword !== "";

    if (!usernameChanging && !passwordChanging) {
      return c.json(
        { error: "Provide a new username and/or new password (at least one must change)." },
        400,
      );
    }

    if (newUsername !== undefined) {
      if (!USERNAME_PATTERN.test(newUsername)) {
        return c.json(
          {
            error:
              "New username must be 3–64 characters and contain only letters, numbers, periods, underscores, or hyphens.",
          },
          400,
        );
      }
      if (usernameChanging) {
        const taken = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?").get(newUsername);
        if (taken) {
          return c.json({ error: "That username is already taken." }, 409);
        }
      }
    }

    if (passwordChanging) {
      if (newPassword!.length < 8 || newPassword!.length > 128) {
        return c.json({ error: "New password must be between 8 and 128 characters." }, 400);
      }
    }

    const block = checkLoginRateLimit(db, ip, user.username);
    if (block.blocked) {
      const retry = block.retryAfterSec ?? 900;
      c.header("Retry-After", String(retry));
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }

    const currentOk = await verifyPassword(currentPassword, user.password_hash);
    if (!currentOk) {
      recordLoginAudit(db, {
        ip,
        username: user.username,
        outcome: "failure",
        reason: "bad_current_password",
      });
      return c.json({ error: "Current password is incorrect." }, 401);
    }

    const sets: string[] = [];
    const params: (string | number)[] = [];
    if (usernameChanging && newUsername) {
      sets.push("username = ?");
      params.push(newUsername);
    }
    if (passwordChanging && newPassword) {
      sets.push("password_hash = ?");
      params.push(await hashPassword(newPassword));
    }
    params.push(userId);
    db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, params);

    deleteSessionsForUser(db, userId);
    const { token, expiresAt } = createSession(db, userId);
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

    const updated = db.query<MeRow, [number]>("SELECT id, username FROM users WHERE id = ?").get(userId);
    if (!updated) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    recordLoginAudit(db, {
      ip,
      username: updated.username,
      outcome: "success",
      reason: "credentials_updated",
    });

    return c.json({ user: { id: updated.id, username: updated.username } });
  });

  return app;
}