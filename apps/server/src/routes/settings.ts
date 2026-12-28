import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import {
  getAppSettings,
  patchAppSettings,
  regenerateWebBasePath,
} from "../db/appSettings";
import { beginTotpSetup, confirmTotpEnable, disableTotp } from "../db/totpSettings";
import { listLoginAudit } from "../security/loginProtection";
import { getSessionUserId } from "../auth/session";
import { getCookie } from "hono/cookie";
import { SESSION_COOKIE } from "../auth/cookie";

type SettingsRouteDeps = {
  masterKey: Uint8Array;
  databasePath: string;
};

function currentUsername(db: Database, c: { req: { header: (n: string) => string | undefined } }): string {
  const token = getCookie(c, SESSION_COOKIE);
  const userId = getSessionUserId(db, token);
  if (userId === null) return "admin";
  const row = db.query<{ username: string }, [number]>("SELECT username FROM users WHERE id = ?").get(userId);
  return row?.username ?? "admin";
}

export function settingsRoutes(db: Database, deps: SettingsRouteDeps) {
  const app = new Hono();

  app.get("/", (c) => {
    const dto = getAppSettings(db);
    return c.json(dto);
  });

  app.patch("/", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const patch: {
      acmeEmail?: string;
      vpnSshEnabled?: boolean;
      sshKnownHostsFile?: string | null;
      webBasePath?: string;
      ipAllowlist?: string;
      subscriptionBaseUrl?: string | null;
      autoStandbyOnNewServer?: boolean;
    } = {};
    if (typeof body.acmeEmail === "string") patch.acmeEmail = body.acmeEmail;
    if (typeof body.vpnSshEnabled === "boolean") patch.vpnSshEnabled = body.vpnSshEnabled;
    if (body.sshKnownHostsFile === null || typeof body.sshKnownHostsFile === "string") {
      patch.sshKnownHostsFile = body.sshKnownHostsFile as string | null;
    }
    if (typeof body.webBasePath === "string") patch.webBasePath = body.webBasePath;
    if (typeof body.ipAllowlist === "string") patch.ipAllowlist = body.ipAllowlist;
    if (body.subscriptionBaseUrl === null || typeof body.subscriptionBaseUrl === "string") {
      patch.subscriptionBaseUrl = body.subscriptionBaseUrl as string | null;
    }
    if (typeof body.autoStandbyOnNewServer === "boolean") {
      patch.autoStandbyOnNewServer = body.autoStandbyOnNewServer;
    }
    try {
      const dto = patchAppSettings(db, patch);
      return c.json(dto);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid settings" }, 400);
    }
  });

  app.post("/security/regenerate-web-base-path", (c) => {
    const dto = regenerateWebBasePath(db);
    return c.json(dto);
  });

  app.get("/security/login-audit", (c) => {
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number(limitRaw) : 50;
    const rows = listLoginAudit(db, Number.isFinite(limit) ? limit : 50);
    return c.json({ entries: rows });
  });

  app.post("/security/totp/setup", async (c) => {
    const username = currentUsername(db, c);
    const result = await beginTotpSetup(db, deps.masterKey, username);
    return c.json(result);
  });

  app.post("/security/totp/enable", async (c) => {
    let body: { code?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const code = typeof body.code === "string" ? body.code : "";
    const ok = await confirmTotpEnable(db, deps.masterKey, code);
    if (!ok) return c.json({ error: "Invalid authentication code" }, 400);
    return c.json({ ok: true, totpEnabled: true });
  });

  app.post("/security/totp/disable", async (c) => {
    let body: { code?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const code = typeof body.code === "string" ? body.code : "";
    const ok = await disableTotp(db, deps.masterKey, code);
    if (!ok) return c.json({ error: "Invalid authentication code" }, 400);
    return c.json({ ok: true, totpEnabled: false });
  });

  return app;
}