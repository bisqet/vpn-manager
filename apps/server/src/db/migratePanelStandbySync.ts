import type { Database } from "bun:sqlite";
import { migratePanelControlPlaneIfNeeded } from "./migratePanelControlPlane";

type TableInfoRow = { name: string };

function panelControlPlaneColumnNames(db: Database): Set<string> {
  return new Set(
    db.query<TableInfoRow, []>("PRAGMA table_info(panel_control_plane)").all().map((r) => r.name),
  );
}

export function migratePanelStandbySyncIfNeeded(db: Database): void {
  migratePanelControlPlaneIfNeeded(db);
  const cols = panelControlPlaneColumnNames(db);
  const add = (name: string, ddl: string) => {
    if (!cols.has(name)) {
      db.run(`ALTER TABLE panel_control_plane ADD COLUMN ${ddl}`);
    }
  };
  add("standby_panel_url", "standby_panel_url TEXT");
  add("standby_panel_host", "standby_panel_host TEXT");
  add("standby_panel_port", "standby_panel_port INTEGER");
  add(
    "standby_sync_interval_min",
    "standby_sync_interval_min INTEGER NOT NULL DEFAULT 15",
  );
  add("last_standby_sync_at", "last_standby_sync_at TEXT");
  add("last_standby_sync_status", "last_standby_sync_status TEXT");
  add("last_standby_sync_error", "last_standby_sync_error TEXT");
}