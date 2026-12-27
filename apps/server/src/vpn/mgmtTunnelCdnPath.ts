import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { DEFAULT_MGMT_CDN_PATH, ensureMgmtTunnelPanelSettings } from "./mgmtTunnelDb";

/** Legacy read fallback for rows written before panel-level paths; never used for new writes. */
export function normalizeCdnPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_MGMT_CDN_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function generateMgmtCdnPath(): string {
  return `/${randomBytes(16).toString("hex")}`;
}

export const CDN_PATH_ROOT_REJECTED =
  "WebSocket path must not be / (nginx would match the site root)";

export const MGMT_CDN_WS_PATH_INVALID_CODE = "invalid" as const;
export const MGMT_CDN_WS_PATH_CONFLICT_CODE = "shared_path_conflict" as const;

export type MgmtCdnWsPathErrorCode =
  | typeof MGMT_CDN_WS_PATH_INVALID_CODE
  | typeof MGMT_CDN_WS_PATH_CONFLICT_CODE;

export class MgmtCdnWsSharedPathConflictError extends Error {
  readonly code = MGMT_CDN_WS_PATH_CONFLICT_CODE;

  constructor(
    message: string,
    readonly panelPath: string,
  ) {
    super(message);
    this.name = "MgmtCdnWsSharedPathConflictError";
  }
}

/** Returns an error message when the normalized path is not allowed for writes. */
export function validateMgmtCdnPathStructure(normalizedPath: string): string | null {
  if (normalizedPath === "/" || /^\/+$/.test(normalizedPath)) {
    return CDN_PATH_ROOT_REJECTED;
  }
  if (normalizedPath.includes("//")) {
    return "Path must not contain empty segments (//)";
  }
  const segments = normalizedPath.split("/");
  if (segments.some((seg) => seg === "..")) {
    return "Path must not contain .. segments";
  }
  if (!/^\/[a-zA-Z0-9._~/-]*$/.test(normalizedPath)) {
    return "Path may only contain URL-safe characters";
  }
  return null;
}

export function validateCdnPathForWrite(
  raw: string | null | undefined,
): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: "Path is required" };
  }
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const structureError = validateMgmtCdnPathStructure(path);
  if (structureError) {
    return { ok: false, error: structureError };
  }
  return { ok: true, path };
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

/** Ensures a persisted panel CDN WebSocket path exists; settings row must already exist. */
export function ensurePanelCdnPath(db: Database): string {
  const existing = getPanelCdnPathRaw(db);
  if (existing) {
    return existing.startsWith("/") ? existing : `/${existing}`;
  }
  const adopted = adoptLegacyPanelCdnPath(db);
  setPanelCdnPath(db, adopted);
  return adopted;
}

/** Creates panel settings when missing, then ensures a stable persisted CDN path. */
export async function ensurePanelCdnPathPersisted(
  db: Database,
  masterKey: Uint8Array,
): Promise<string> {
  await ensureMgmtTunnelPanelSettings(db, masterKey);
  return ensurePanelCdnPath(db);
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
  | { ok: false; error: string; code: MgmtCdnWsPathErrorCode };

export function resolveCdnWsTunnelPath(
  db: Database,
  input: { profileId: number; requestedPath?: string | null },
): ResolveCdnWsPathResult {
  const panelPath = ensurePanelCdnPath(db);
  const trimmedRequest = (input.requestedPath ?? "").trim();
  if (!trimmedRequest) {
    return { ok: true, path: panelPath };
  }

  const validated = validateCdnPathForWrite(input.requestedPath);
  if (!validated.ok) {
    return { ok: false, error: validated.error, code: MGMT_CDN_WS_PATH_INVALID_CODE };
  }
  const formatted = validated.path;

  const others = listOtherEnabledCdnWsTunnels(db, input.profileId);
  if (others.length > 0 && formatted !== panelPath) {
    const message = `All enabled CDN WebSocket management tunnels on this panel share one path (currently ${panelPath}). Disable the other enabled CDN tunnel(s) before changing the shared path.`;
    return {
      ok: false,
      error: message,
      code: MGMT_CDN_WS_PATH_CONFLICT_CODE,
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