import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_HASH_PREFIX = "sha256:";

let hourlyCleanupTimer: ReturnType<typeof setInterval> | null = null;

export function hashSessionDbId(token: string): string {
  const hex = createHash("sha256").update(token, "utf8").digest("hex");
  return `${SESSION_HASH_PREFIX}${hex}`;
}

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function deleteExpiredSessions(db: Database): void {
  db.query("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
}

export function startSessionCleanupTimer(db: Database): void {
  if (hourlyCleanupTimer) return;
  hourlyCleanupTimer = setInterval(() => {
    try {
      deleteExpiredSessions(db);
    } catch {
      /* ignore */
    }
  }, 60 * 60 * 1000);
  hourlyCleanupTimer.unref?.();
}

export function createSession(db: Database, userId: number): { token: string; expiresAt: number } {
  deleteExpiredSessions(db);
  const token = newSessionToken();
  const expiresAt = Date.now() + WEEK_MS;
  const dbId = hashSessionDbId(token);
  db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES ($id, $uid, $exp)").run({
    $id: dbId,
    $uid: userId,
    $exp: expiresAt,
  });
  return { token, expiresAt };
}

export function getSessionUserId(db: Database, token: string | undefined): number | null {
  if (!token) return null;
  const dbId = hashSessionDbId(token);
  const row = db
    .query<{ user_id: number; expires_at: number }, [string]>(
      "SELECT user_id, expires_at FROM sessions WHERE id = ?",
    )
    .get(dbId);
  if (!row) return null;
  if (row.expires_at < Date.now()) return null;
  return row.user_id;
}

export function deleteSession(db: Database, token: string): void {
  const dbId = hashSessionDbId(token);
  db.query("DELETE FROM sessions WHERE id = ?").run(dbId);
}

export function deleteSessionsForUser(db: Database, userId: number): void {
  db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

/** For tests: insert session with raw cookie token (stores hashed id). */
export function seedSessionForTests(db: Database, cookieToken: string, userId: number, expiresAt: number): void {
  const dbId = hashSessionDbId(cookieToken);
  db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(
    dbId,
    userId,
    expiresAt,
  );
}