import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { DEFAULT_MGMT_CDN_PATH } from "./mgmtTunnelDb";

/** Legacy read fallback for rows written before panel-level paths; never used for new writes. */
export function normalizeCdnPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_MGMT_CDN_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function generateMgmtCdnPath(): string {
  return `/${randomBytes(16).toString("hex")}`;
}

export function formatCdnPathInput(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function adoptLegacyPanelCdnPath(db: Database): string {
  const cdnRows = db
    .query<{ cdn_path: string | null }, []>(
      `SELECT cdn_path FROM vpn_profile_mgmt_tunnels WHERE mode = 'cdn-ws'`,
    )
    .all();

  const withPath = cdnRows.find((r) => (r.cdn_path ?? "").trim() !== "");
  if (withPath) {
    return normalizeCdnPath(withPath.cdn_path);
  }
  if (cdnRows.length > 0) {
    return DEFAULT_MGMT_CDN_PATH;
  }
  return generateMgmtCdnPath();
}

export function getPanelCdnPathRaw(db: Database): string | null {
  const row = db
    .query<{ cdn_path: string | null }, []>(
      `SELECT cdn_path FROM mgmt_tunnel_panel_settings WHERE id = 1`,
    )
    .get();
  const raw = row?.cdn_path ?? null;
  if (raw == null || raw.trim() === "") return null;
  return raw.trim();
}

export function setPanelCdnPath(db: Database, path: string): void {
  db.query(
    `UPDATE mgmt_tunnel_panel_settings SET cdn_path = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(path);
}

/** Ensures a persisted panel CDN WebSocket path exists; generates one when still unset. */
export function ensurePanelCdnPath(db: Database): string {
  const existing = getPanelCdnPathRaw(db);
  if (existing) {
    return existing.startsWith("/") ? existing : `/${existing}`;
  }
  const adopted = adoptLegacyPanelCdnPath(db);
  setPanelCdnPath(db, adopted);
  return adopted;
}

export function listOtherEnabledCdnWsTunnels(db: Database, excludeProfileId: number) {
  return db
    .query<{ profile_id: number; cdn_path: string | null }, [number]>(
      `SELECT profile_id, cdn_path
       FROM vpn_profile_mgmt_tunnels
       WHERE enabled = 1 AND mode = 'cdn-ws' AND profile_id != ?`,
    )
    .all(excludeProfileId);
}

export type ResolveCdnWsPathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export function resolveCdnWsTunnelPath(
  db: Database,
  input: { profileId: number; requestedPath?: string | null },
): ResolveCdnWsPathResult {
  const panelPath = ensurePanelCdnPath(db);
  const formatted = formatCdnPathInput(input.requestedPath);

  if (!formatted) {
    return { ok: true, path: panelPath };
  }

  const others = listOtherEnabledCdnWsTunnels(db, input.profileId);
  if (others.length > 0 && formatted !== panelPath) {
    return {
      ok: false,
      error: `All CDN WebSocket management tunnels share one WebSocket path on this panel (currently ${panelPath}). Change the shared path in panel settings or use the same path.`,
    };
  }

  if (formatted !== panelPath) {
    setPanelCdnPath(db, formatted);
    return { ok: true, path: formatted };
  }

  return { ok: true, path: panelPath };
}

export function resolvePanelCdnPathForOps(db: Database): string {
  return normalizeCdnPath(ensurePanelCdnPath(db));
}