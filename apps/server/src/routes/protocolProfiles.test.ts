import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import type { Env } from "../env";
import { createApp } from "../index";
import { seedTestSession } from "../testHelpers/session";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(3),
};

describe("protocolProfilesRoutes", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
  });

  test("GET /api/protocol-profiles returns catalog entries", async () => {
    const app = createApp(db, env);
    const res = await app.request("/api/protocol-profiles", {
      headers: { cookie: `${SESSION_COOKIE}=session-token` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profiles: Array<{ kind: string; label: string }> };
    expect(body.profiles.length).toBeGreaterThan(5);
    expect(body.profiles.some((p) => p.kind === "hysteria2")).toBe(true);
  });
});