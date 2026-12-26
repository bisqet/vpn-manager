import type { Database } from "bun:sqlite";

export function migratePanelControlPlaneIfNeeded(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS panel_control_plane (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      instance_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'standby')),
      epoch INTEGER NOT NULL DEFAULT 1,
      standby_source_url TEXT,
      last_fenced_at TEXT,
      last_fenced_reason TEXT,
      standby_target_profile_id INTEGER REFERENCES vpn_profiles(id) ON DELETE SET NULL,
      last_transfer_json TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}