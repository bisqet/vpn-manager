import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import type { Env } from "../env";
import { createApp } from "../index";
import { resetStabilityMonitorForTests } from "../monitoring/stabilityMonitor";
import { seedTestSession } from "../testHelpers/session";

const masterKey = new Uint8Array(32).fill(3);
const baseEnv: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey,
};

const EXAMPLE_WEBHOOK = "https://discord.com/api/webhooks/1111111111111111111/abcdefghijklmnopqrstuvwxyz_1234567890";

describe("monitoringRoutes", () => {
  let db: Database;

  beforeEach(() => {
    resetStabilityMonitorForTests();
    process.env.VPN_MANAGER_MONITORING_DISABLED = "1";
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
  });

  test("PUT masks secrets on GET and preserves webhook when omitted", async () => {
    const app = createApp(db, { ...baseEnv });
    const putRes = await app.request("/api/monitoring/discord", {
      method: "PUT",
      headers: {
        Cookie: `${SESSION_COOKIE}=session-token`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
        webhookUrl: EXAMPLE_WEBHOOK,
        probeIntervalSec: 25,
        alertThreshold: 2,
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { webhookUrlMasked: string; webhookUrlConfigured: boolean };
    expect(putBody.webhookUrlConfigured).toBe(true);
    expect(putBody.webhookUrlMasked).toContain("••••");

    const patchRes = await app.request("/api/monitoring/discord", {
      method: "PUT",
      headers: {
        Cookie: `${SESSION_COOKIE}=session-token`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { webhookUrlConfigured: boolean; enabled: boolean };
    expect(patchBody.enabled).toBe(false);
    expect(patchBody.webhookUrlConfigured).toBe(true);
  });

  test("POST test uses mocked delivery via fetch override in monitor tick", async () => {
    const app = createApp(db, { ...baseEnv });
    await app.request("/api/monitoring/discord", {
      method: "PUT",
      headers: {
        Cookie: `${SESSION_COOKIE}=session-token`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true, webhookUrl: EXAMPLE_WEBHOOK }),
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("discord.com")) {
        return new Response("", { status: 204 });
      }
      return originalFetch(input, init);
    };
    try {
      const testRes = await app.request("/api/monitoring/discord/test", {
        method: "POST",
        headers: { Cookie: `${SESSION_COOKIE}=session-token` },
      });
      expect(testRes.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});