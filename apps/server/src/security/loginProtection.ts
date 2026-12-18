import type { Database } from "bun:sqlite";

export type LoginAuditOutcome = "success" | "failure";

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const AUDIT_RETENTION_DAYS = 90;
const MAX_AUDIT_ROWS = 10_000;

export type LoginBlockState = {
  blocked: boolean;
  retryAfterSec?: number;
  reason?: "ip" | "username";
};

function countRecentFailures(
  db: Database,
  column: "ip" | "username",
  value: string,
  sinceMs: number,
): number {
  const col = column === "ip" ? "ip" : "username";
  const row = db
    .query<{ c: number }, [string, number]>(
      `SELECT COUNT(*) AS c FROM login_audit_log
       WHERE ${col} = ? AND outcome = 'failure' AND created_at_ms >= ?`,
    )
    .get(value, sinceMs);
  return row?.c ?? 0;
}

export function checkLoginRateLimit(
  db: Database,
  ip: string,
  username: string,
  nowMs = Date.now(),
): LoginBlockState {
  const since = nowMs - LOGIN_WINDOW_MS;
  const ipFails = countRecentFailures(db, "ip", ip, since);
  if (ipFails >= LOGIN_MAX_FAILURES) {
    return {
      blocked: true,
      retryAfterSec: Math.ceil(LOGIN_LOCKOUT_MS / 1000),
      reason: "ip",
    };
  }
  if (username) {
    const userFails = countRecentFailures(db, "username", username, since);
    if (userFails >= LOGIN_MAX_FAILURES) {
      return {
        blocked: true,
        retryAfterSec: Math.ceil(LOGIN_LOCKOUT_MS / 1000),
        reason: "username",
      };
    }
  }
  return { blocked: false };
}

export function recordLoginAudit(
  db: Database,
  row: {
    ip: string;
    username: string;
    outcome: LoginAuditOutcome;
    reason: string;
    createdAtMs?: number;
  },
): void {
  const createdAtMs = row.createdAtMs ?? Date.now();
  db.run(
    `INSERT INTO login_audit_log (ip, username, outcome, reason, created_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
    [row.ip, row.username, row.outcome, row.reason, createdAtMs],
  );
  const cutoffMs = createdAtMs - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  db.run(`DELETE FROM login_audit_log WHERE created_at_ms < ?`, [cutoffMs]);
  const countRow = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM login_audit_log").get();
  const excess = (countRow?.c ?? 0) - MAX_AUDIT_ROWS;
  if (excess > 0) {
    db.run(
      `DELETE FROM login_audit_log WHERE id IN (
         SELECT id FROM login_audit_log ORDER BY created_at_ms ASC LIMIT ?
       )`,
      [excess],
    );
  }
}

export type LoginAuditRow = {
  id: number;
  ip: string;
  username: string;
  outcome: LoginAuditOutcome;
  reason: string;
  createdAtMs: number;
};

export function listLoginAudit(db: Database, limit = 50): LoginAuditRow[] {
  const capped = Math.min(Math.max(1, limit), 200);
  return db
    .query<LoginAuditRow, [number]>(
      `SELECT id, ip, username, outcome, reason, created_at_ms AS createdAtMs
       FROM login_audit_log ORDER BY created_at_ms DESC LIMIT ?`,
    )
    .all(capped);
}