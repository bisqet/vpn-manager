import type { Database } from "bun:sqlite";
import { seedSessionForTests } from "../auth/session";

export const TEST_SESSION_COOKIE_VALUE = "session-token";

export function seedTestSession(
  db: Database,
  opts?: { userId?: number; token?: string; expiresAt?: number },
): string {
  const token = opts?.token ?? TEST_SESSION_COOKIE_VALUE;
  const userId = opts?.userId ?? 1;
  const expiresAt = opts?.expiresAt ?? Date.now() + 60 * 60 * 1000;
  seedSessionForTests(db, token, userId, expiresAt);
  return token;
}