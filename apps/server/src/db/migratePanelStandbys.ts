import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function appSettingsColumnNames(db: Database): Set<string> {
  return new Set(
    db.query<TableInfoRow, []>("PRAGMA table_info(app_settings)").all().map((r) => r.name),
  );
}

export function migratePanelStandbysIfNeeded(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS panel_standby_mirrors (
      target_profile_id INTEGER PRIMARY KEY REFERENCES vpn_profiles(id) ON DELETE CASCADE,
      panel_url TEXT NOT NULL,
      panel_host TEXT NOT NULL,
      panel_port INTEGER NOT NULL DEFAULT 2053,
      sync_interval_min INTEGER NOT NULL DEFAULT 15,
      last_sync_at TEXT,
      last_sync_status TEXT,
      last_sync_error TEXT,
      auto_provisioned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const appCols = appSettingsColumnNames(db);
  if (!appCols.has("auto_standby_on_new_server")) {
    db.run(
      `ALTER TABLE app_settings ADD COLUMN auto_standby_on_new_server INTEGER NOT NULL DEFAULT 0`,
    );
  }

  const row = db
    .query<
      {
        standby_target_profile_id: number | null;
        standby_panel_url: string | null;
        standby_panel_host: string | null;
        standby_panel_port: number | null;
        standby_sync_interval_min: number | null;
        last_standby_sync_at: string | null;
        last_standby_sync_status: string | null;
        last_standby_sync_error: string | null;
      },
      [number]
    >(
      `SELECT standby_target_profile_id, standby_panel_url, standby_panel_host, standby_panel_port,
        standby_sync_interval_min, last_standby_sync_at, last_standby_sync_status, last_standby_sync_error
       FROM panel_control_plane WHERE id = 1`,
    )
    .get(1);

  if (
    row?.standby_target_profile_id != null &&
    row.standby_panel_url != null &&
    row.standby_panel_url.trim() !== ""
  ) {
    db.run(
      `INSERT OR IGNORE INTO panel_standby_mirrors (
        target_profile_id, panel_url, panel_host, panel_port, sync_interval_min,
        last_sync_at, last_sync_status, last_sync_error, auto_provisioned
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        row.standby_target_profile_id,
        row.standby_panel_url,
        row.standby_panel_host ?? "",
        row.standby_panel_port ?? 2053,
        row.standby_sync_interval_min ?? 15,
        row.last_standby_sync_at,
        row.last_standby_sync_status,
        row.last_standby_sync_error,
      ],
    );
  }
}