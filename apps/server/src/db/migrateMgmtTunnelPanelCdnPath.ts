import type { Database } from "bun:sqlite";
import {
  adoptLegacyPanelCdnPath,
  generateMgmtCdnPath,
  normalizeCdnPath,
} from "../vpn/mgmtTunnelCdnPath";

function panelSettingsHasCdnPathColumn(db: Database): boolean {
  const cols = db
    .query<{ name: string }, []>(`PRAGMA table_info(mgmt_tunnel_panel_settings)`)
    .all();
  return cols.some((c) => c.name === "cdn_path");
}

export function migrateMgmtTunnelPanelCdnPathIfNeeded(db: Database): void {
  if (!panelSettingsHasCdnPathColumn(db)) {
    db.exec(`ALTER TABLE mgmt_tunnel_panel_settings ADD COLUMN cdn_path TEXT`);
  }

  const row = db
    .query<{ cdn_path: string | null }, []>(
      `SELECT cdn_path FROM mgmt_tunnel_panel_settings WHERE id = 1`,
    )
    .get();

  if (!row) {
    return;
  }

  if (row.cdn_path != null && row.cdn_path.trim() !== "") {
    return;
  }

  const adopted = adoptLegacyPanelCdnPath(db);
  db.query(
    `UPDATE mgmt_tunnel_panel_settings SET cdn_path = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(adopted);

  const syncedPath = normalizeCdnPath(adopted);
  db.query(
    `UPDATE vpn_profile_mgmt_tunnels
     SET cdn_path = ?, updated_at = datetime('now')
     WHERE enabled = 1 AND mode = 'cdn-ws'`,
  ).run(syncedPath);

  const stillNull = db
    .query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM mgmt_tunnel_panel_settings WHERE id = 1 AND (cdn_path IS NULL OR cdn_path = '')`,
    )
    .get()?.c;
  if (stillNull === 1) {
    const random = generateMgmtCdnPath();
    db.query(`UPDATE mgmt_tunnel_panel_settings SET cdn_path = ? WHERE id = 1`).run(random);
  }
}