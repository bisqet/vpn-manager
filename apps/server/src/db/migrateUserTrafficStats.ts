import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function vpnUserColumnNames(db: Database): Set<string> {
  return new Set(
    db.query<TableInfoRow, []>("PRAGMA table_info(vpn_users)").all().map((r) => r.name),
  );
}

/**
 * Idempotently add per-user traffic statistics, quota, expiry, and online-tracking
 * columns to vpn_users, and backfill initial counters from linked relay_subscribers.
 */
export function migrateUserTrafficStatsIfNeeded(db: Database): void {
  const hasUsers = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vpn_users'",
    )
    .get();
  if (!hasUsers) return;

  const cols = vpnUserColumnNames(db);
  let addedTrafficCols = false;

  if (!cols.has("upload_bytes")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN upload_bytes INTEGER NOT NULL DEFAULT 0;");
    addedTrafficCols = true;
  }
  if (!cols.has("download_bytes")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN download_bytes INTEGER NOT NULL DEFAULT 0;");
    addedTrafficCols = true;
  }
  if (!cols.has("traffic_limit_bytes")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN traffic_limit_bytes INTEGER NOT NULL DEFAULT 0;");
  }
  if (!cols.has("expire_at")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN expire_at INTEGER NOT NULL DEFAULT 0;");
  }
  if (!cols.has("last_seen_at")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN last_seen_at TEXT;");
  }
  if (!cols.has("online_connections")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN online_connections INTEGER NOT NULL DEFAULT 0;");
  }
  if (!cols.has("stats_updated_at")) {
    db.exec("ALTER TABLE vpn_users ADD COLUMN stats_updated_at TEXT;");
  }

  if (addedTrafficCols) {
    const hasSubs = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_subscribers'",
      )
      .get();
    if (hasSubs) {
      db.exec(`
        UPDATE vpn_users
        SET
          upload_bytes = COALESCE((
            SELECT SUM(rs.traffic_upload)
            FROM vpn_user_chains vuc
            JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
            WHERE vuc.user_id = vpn_users.id
          ), 0),
          download_bytes = COALESCE((
            SELECT SUM(rs.traffic_download)
            FROM vpn_user_chains vuc
            JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
            WHERE vuc.user_id = vpn_users.id
          ), 0),
          traffic_limit_bytes = COALESCE((
            SELECT MAX(rs.traffic_total)
            FROM vpn_user_chains vuc
            JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
            WHERE vuc.user_id = vpn_users.id
          ), 0),
          expire_at = COALESCE((
            SELECT MAX(rs.traffic_expire)
            FROM vpn_user_chains vuc
            JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
            WHERE vuc.user_id = vpn_users.id
          ), 0)
        WHERE upload_bytes = 0 AND download_bytes = 0;
      `);
    }
  }
}
