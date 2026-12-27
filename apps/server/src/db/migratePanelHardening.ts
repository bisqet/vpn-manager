import type { Database } from "bun:sqlite";
import { migratePanelControlPlaneIfNeeded } from "./migratePanelControlPlane";

export function migratePanelHardeningIfNeeded(db: Database): void {
  migratePanelControlPlaneIfNeeded(db);
  const cols = db
    .query<{ name: string }, []>(`PRAGMA table_info(panel_control_plane)`)
    .all()
    .map((c) => c.name);
  if (!cols.includes("primary_public_panel_url")) {
    db.exec(`ALTER TABLE panel_control_plane ADD COLUMN primary_public_panel_url TEXT`);
  }
  if (!cols.includes("standby_source_profile_id")) {
    db.exec(
      `ALTER TABLE panel_control_plane ADD COLUMN standby_source_profile_id INTEGER REFERENCES vpn_profiles(id) ON DELETE SET NULL`,
    );
  }
  if (!cols.includes("last_promote_json")) {
    db.exec(`ALTER TABLE panel_control_plane ADD COLUMN last_promote_json TEXT`);
  }
}