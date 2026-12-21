import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function vpnProfilesColumns(db: Database): Set<string> {
  const rows = db.query<TableInfoRow, []>("PRAGMA table_info(vpn_profiles)").all();
  return new Set(rows.map((r) => r.name));
}

export function migrateVpnProfileServerStatusIfNeeded(db: Database): void {
  const cols = vpnProfilesColumns(db);
  if (!cols.has("server_status")) {
    db.exec(`
      ALTER TABLE vpn_profiles ADD COLUMN server_status TEXT NOT NULL DEFAULT 'unknown'
        CHECK(server_status IN ('unknown','checking','online','unreachable'));
    `);
  }
  if (!cols.has("server_latency_ms")) {
    db.exec(`ALTER TABLE vpn_profiles ADD COLUMN server_latency_ms INTEGER;`);
  }
  if (!cols.has("server_status_error")) {
    db.exec(`ALTER TABLE vpn_profiles ADD COLUMN server_status_error TEXT;`);
  }
  if (!cols.has("server_status_checked_at")) {
    db.exec(`ALTER TABLE vpn_profiles ADD COLUMN server_status_checked_at TEXT;`);
  }
}
