import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function columnNames(db: Database, table: string): Set<string> {
  return new Set(
    db.query<TableInfoRow, []>(`PRAGMA table_info(${table})`).all().map((r) => r.name),
  );
}

/** Idempotently add limit enforcement columns on vpn_users and relay_subscribers. */
export function migrateUserLimitEnforcementIfNeeded(db: Database): void {
  const hasUsers = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vpn_users'",
    )
    .get();
  if (hasUsers) {
    const userCols = columnNames(db, "vpn_users");
    if (!userCols.has("limit_blocked")) {
      db.exec("ALTER TABLE vpn_users ADD COLUMN limit_blocked INTEGER NOT NULL DEFAULT 0;");
    }
  }

  const hasSubs = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_subscribers'",
    )
    .get();
  if (hasSubs) {
    const subCols = columnNames(db, "relay_subscribers");
    if (!subCols.has("limit_sync_pending")) {
      db.exec(
        "ALTER TABLE relay_subscribers ADD COLUMN limit_sync_pending INTEGER NOT NULL DEFAULT 0;",
      );
    }
  }
}