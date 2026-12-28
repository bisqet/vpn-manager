import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

export type PanelRole = "primary" | "standby";

export type StandbySyncStatus = "ok" | "error" | null;

export type PanelControlPlaneRow = {
  id: number;
  instance_id: string;
  role: PanelRole;
  epoch: number;
  standby_source_url: string | null;
  last_fenced_at: string | null;
  last_fenced_reason: string | null;
  standby_target_profile_id: number | null;
  standby_panel_url: string | null;
  standby_panel_host: string | null;
  standby_panel_port: number | null;
  standby_sync_interval_min: number;
  last_standby_sync_at: string | null;
  last_standby_sync_status: StandbySyncStatus;
  last_standby_sync_error: string | null;
  last_transfer_json: string | null;
  last_promote_json: string | null;
  primary_public_panel_url: string | null;
  standby_source_profile_id: number | null;
  updated_at: string;
};

export type StandbyMirrorConfig = {
  targetProfileId: number;
  panelUrl: string;
  panelHost: string;
  panelPort: number;
  syncIntervalMin?: number;
};

export type PanelTransferSummary = {
  at: string;
  targetProfileId: number;
  targetHost: string;
  newPanelUrl: string;
  previousEpoch: number;
  newEpoch: number;
  targetInstanceId: string;
};

type Row = PanelControlPlaneRow;

function rowFromDb(raw: Row): PanelControlPlaneRow {
  return raw;
}

export function getPanelControlPlane(db: Database): PanelControlPlaneRow {
  let row = db
    .query<Row, [number]>("SELECT * FROM panel_control_plane WHERE id = 1")
    .get(1);
  if (!row) {
    const instanceId = randomUUID();
    db.query(
      `INSERT INTO panel_control_plane (id, instance_id, role, epoch)
       VALUES (1, ?, 'primary', 1)`,
    ).run(instanceId);
    row = db.query<Row, [number]>("SELECT * FROM panel_control_plane WHERE id = 1").get(1)!;
  }
  return rowFromDb(row);
}

export function isPrimaryPanel(db: Database): boolean {
  return getPanelControlPlane(db).role === "primary";
}

export function setPanelRole(
  db: Database,
  opts: {
    role: PanelRole;
    epoch?: number;
    standbySourceUrl?: string | null;
    lastFencedReason?: string | null;
    standbyTargetProfileId?: number | null;
  },
): PanelControlPlaneRow {
  const current = getPanelControlPlane(db);
  const epoch = opts.epoch ?? current.epoch;
  const fencedAt =
    opts.role === "standby" && opts.lastFencedReason
      ? new Date().toISOString()
      : opts.role === "primary"
        ? null
        : current.last_fenced_at;
  db.query(
    `UPDATE panel_control_plane SET
      role = ?,
      epoch = ?,
      standby_source_url = ?,
      last_fenced_at = ?,
      last_fenced_reason = ?,
      standby_target_profile_id = COALESCE(?, standby_target_profile_id),
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(
    opts.role,
    epoch,
    opts.standbySourceUrl ?? (opts.role === "primary" ? null : current.standby_source_url),
    fencedAt,
    opts.lastFencedReason ?? (opts.role === "primary" ? null : current.last_fenced_reason),
    opts.standbyTargetProfileId ?? null,
  );
  return getPanelControlPlane(db);
}

export function bumpPanelEpoch(
  db: Database,
  opts?: { instanceId?: string },
): PanelControlPlaneRow {
  const current = getPanelControlPlane(db);
  const nextEpoch = current.epoch + 1;
  const instanceId = opts?.instanceId ?? current.instance_id;
  db.query(
    `UPDATE panel_control_plane SET
      instance_id = ?,
      role = 'primary',
      epoch = ?,
      standby_source_url = NULL,
      last_fenced_reason = NULL,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(instanceId, nextEpoch);
  return getPanelControlPlane(db);
}

export function recordLastTransfer(db: Database, summary: PanelTransferSummary): void {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET last_transfer_json = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(JSON.stringify(summary));
}

export type PanelPromotePersisted = {
  at: string;
  jobId: string;
  durationMs: number;
  steps: unknown[];
  result: unknown;
  /** Instance id of the panel that executed the promote job. */
  panelInstanceId: string;
  /** Epoch on that panel when the promote finished (success) or failed. */
  panelEpoch: number;
  status: "ok" | "fail";
};

/** SQL fragment to strip promote UI state from snapshots pushed to other hosts. */
export function sqlClearLastPromoteField(): string {
  return "last_promote_json = NULL,";
}

export function recordLastPromote(db: Database, summary: PanelPromotePersisted): void {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET last_promote_json = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(JSON.stringify(summary));
}

export function dismissLastPromote(db: Database, jobId: string): boolean {
  const row = getPanelControlPlane(db);
  const parsed = parseLastPromote(row.last_promote_json);
  if (!parsed || parsed.jobId !== jobId) {
    return false;
  }
  db.query(
    `UPDATE panel_control_plane SET last_promote_json = NULL, updated_at = datetime('now') WHERE id = 1`,
  ).run();
  return true;
}

export function parseLastPromote(
  raw: string | null,
): PanelPromotePersisted | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as PanelPromotePersisted;
    if (!parsed.panelInstanceId || !parsed.status) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveLastPromoteForStatus(db: Database): PanelPromotePersisted | null {
  const row = getPanelControlPlane(db);
  const parsed = parseLastPromote(row.last_promote_json);
  if (!parsed) return null;
  if (parsed.panelInstanceId !== row.instance_id) {
    return null;
  }
  if (parsed.status === "ok") {
    if (row.role !== "primary" || row.epoch !== parsed.panelEpoch) {
      return null;
    }
    return parsed;
  }
  if (parsed.status === "fail" && row.role === "standby") {
    return parsed;
  }
  return null;
}

export function setStandbyTargetProfile(db: Database, profileId: number | null): void {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET standby_target_profile_id = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(profileId);
}

export function setStandbySourceProfileId(db: Database, profileId: number | null): void {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET standby_source_profile_id = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(profileId);
}

export function promotePanelControlPlane(
  db: Database,
  opts: { instanceId: string; epoch: number; selfProfileId?: number | null },
): PanelControlPlaneRow {
  getPanelControlPlane(db);
  if (opts.selfProfileId != null) {
    removeStandbyMirror(db, opts.selfProfileId);
  }
  db.query(
    `UPDATE panel_control_plane SET
      instance_id = ?,
      role = 'primary',
      epoch = ?,
      standby_source_url = NULL,
      standby_source_profile_id = NULL,
      last_fenced_reason = NULL,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(opts.instanceId, opts.epoch);
  syncLegacyStandbyMirrorColumns(db);
  return getPanelControlPlane(db);
}

export type StandbyMirrorDto = {
  targetProfileId: number;
  panelUrl: string;
  panelHost: string;
  panelPort: number;
  syncIntervalMin: number;
  lastSyncAt: string | null;
  lastSyncStatus: StandbySyncStatus;
  lastSyncError: string | null;
  autoProvisioned: boolean;
};

type StandbyMirrorRow = {
  target_profile_id: number;
  panel_url: string;
  panel_host: string;
  panel_port: number;
  sync_interval_min: number;
  last_sync_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
  auto_provisioned: number;
  created_at: string;
  updated_at: string;
};

function mirrorRowToDto(row: StandbyMirrorRow): StandbyMirrorDto {
  const status = row.last_sync_status;
  const lastSyncStatus: StandbySyncStatus =
    status === "ok" || status === "error" ? status : null;
  return {
    targetProfileId: row.target_profile_id,
    panelUrl: row.panel_url,
    panelHost: row.panel_host,
    panelPort: row.panel_port,
    syncIntervalMin: row.sync_interval_min,
    lastSyncAt: row.last_sync_at,
    lastSyncStatus,
    lastSyncError: row.last_sync_error,
    autoProvisioned: row.auto_provisioned === 1,
  };
}

export function listStandbyMirrors(db: Database): StandbyMirrorDto[] {
  const rows = db
    .query<StandbyMirrorRow, []>(
      `SELECT * FROM panel_standby_mirrors
       ORDER BY created_at ASC, target_profile_id ASC`,
    )
    .all();
  return rows.map(mirrorRowToDto);
}

export function getStandbyMirror(db: Database, targetProfileId: number): StandbyMirrorDto | null {
  const row = db
    .query<StandbyMirrorRow, [number]>(
      `SELECT * FROM panel_standby_mirrors WHERE target_profile_id = ?`,
    )
    .get(targetProfileId);
  return row ? mirrorRowToDto(row) : null;
}

export function upsertStandbyMirror(
  db: Database,
  config: StandbyMirrorConfig & { autoProvisioned?: boolean; resetSyncState?: boolean },
): StandbyMirrorDto {
  getPanelControlPlane(db);
  const interval = config.syncIntervalMin ?? 15;
  const autoProvisioned = config.autoProvisioned ? 1 : 0;
  const existing = getStandbyMirror(db, config.targetProfileId);
  const resetSync = config.resetSyncState !== false && !existing;
  if (existing) {
    const auto =
      config.autoProvisioned === true
        ? 1
        : db
            .query<{ auto_provisioned: number }, [number]>(
              `SELECT auto_provisioned FROM panel_standby_mirrors WHERE target_profile_id = ?`,
            )
            .get(config.targetProfileId)!.auto_provisioned;
  db.query(
    `UPDATE panel_standby_mirrors SET
      panel_url = ?,
      panel_host = ?,
      panel_port = ?,
      sync_interval_min = ?,
      auto_provisioned = ?,
      last_sync_at = CASE WHEN ? THEN NULL ELSE last_sync_at END,
      last_sync_status = CASE WHEN ? THEN NULL ELSE last_sync_status END,
      last_sync_error = CASE WHEN ? THEN NULL ELSE last_sync_error END,
      updated_at = datetime('now')
     WHERE target_profile_id = ?`,
  ).run(
    config.panelUrl,
    config.panelHost,
    config.panelPort,
    interval,
    auto,
    resetSync ? 1 : 0,
    resetSync ? 1 : 0,
    resetSync ? 1 : 0,
    config.targetProfileId,
  );
  } else {
    db.query(
      `INSERT INTO panel_standby_mirrors (
        target_profile_id, panel_url, panel_host, panel_port, sync_interval_min,
        last_sync_at, last_sync_status, last_sync_error, auto_provisioned
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
    ).run(
      config.targetProfileId,
      config.panelUrl,
      config.panelHost,
      config.panelPort,
      interval,
      autoProvisioned,
    );
  }
  syncLegacyStandbyMirrorColumns(db);
  return getStandbyMirror(db, config.targetProfileId)!;
}

export function removeStandbyMirror(db: Database, targetProfileId: number): boolean {
  const result = db
    .query(`DELETE FROM panel_standby_mirrors WHERE target_profile_id = ?`)
    .run(targetProfileId);
  syncLegacyStandbyMirrorColumns(db);
  return result.changes > 0;
}

export function clearAllStandbyMirrors(db: Database): void {
  db.run(`DELETE FROM panel_standby_mirrors`);
  syncLegacyStandbyMirrorColumns(db);
}

export function recordStandbyMirrorSyncResult(
  db: Database,
  targetProfileId: number,
  result: { status: "ok" | "error"; error?: string | null },
): void {
  db.query(
    `UPDATE panel_standby_mirrors SET
      last_sync_at = datetime('now'),
      last_sync_status = ?,
      last_sync_error = ?,
      updated_at = datetime('now')
     WHERE target_profile_id = ?`,
  ).run(
    result.status,
    result.status === "error" ? (result.error ?? "unknown error") : null,
    targetProfileId,
  );
  syncLegacyStandbyMirrorColumns(db);
}

export function sqlSyncLegacyStandbyMirrorColumns(): string {
  return `UPDATE panel_control_plane SET
    standby_target_profile_id = (
      SELECT target_profile_id FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    standby_panel_url = (
      SELECT panel_url FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    standby_panel_host = (
      SELECT panel_host FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    standby_panel_port = COALESCE((
      SELECT panel_port FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ), 2053),
    standby_sync_interval_min = COALESCE((
      SELECT sync_interval_min FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ), 15),
    last_standby_sync_at = (
      SELECT last_sync_at FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    last_standby_sync_status = (
      SELECT last_sync_status FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    last_standby_sync_error = (
      SELECT last_sync_error FROM panel_standby_mirrors
      ORDER BY created_at ASC, target_profile_id ASC LIMIT 1
    ),
    updated_at = datetime('now')
   WHERE id = 1;`;
}

export function syncLegacyStandbyMirrorColumns(db: Database): void {
  getPanelControlPlane(db);
  db.exec(sqlSyncLegacyStandbyMirrorColumns());
}

export function setStandbyMirrorConfig(db: Database, config: StandbyMirrorConfig): PanelControlPlaneRow {
  upsertStandbyMirror(db, { ...config, resetSyncState: true });
  return getPanelControlPlane(db);
}

export function clearStandbyMirrorConfig(db: Database): PanelControlPlaneRow {
  clearAllStandbyMirrors(db);
  return getPanelControlPlane(db);
}

export function recordStandbySyncResult(
  db: Database,
  result: { status: "ok" | "error"; error?: string | null },
): void {
  const first = listStandbyMirrors(db)[0];
  if (first) {
    recordStandbyMirrorSyncResult(db, first.targetProfileId, result);
    return;
  }
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET
      last_standby_sync_at = datetime('now'),
      last_standby_sync_status = ?,
      last_standby_sync_error = ?,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(result.status, result.status === "error" ? (result.error ?? "unknown error") : null);
}

/** Legacy view of the first standby mirror (dual-synced on panel_control_plane.standby_*). */
export function standbyMirrorFromRow(row: PanelControlPlaneRow) {
  if (row.standby_target_profile_id == null || !row.standby_panel_url) {
    return null;
  }
  return {
    targetProfileId: row.standby_target_profile_id,
    panelUrl: row.standby_panel_url,
    panelHost: row.standby_panel_host ?? "",
    panelPort: row.standby_panel_port ?? 2053,
    syncIntervalMin: row.standby_sync_interval_min ?? 15,
    lastSyncAt: row.last_standby_sync_at,
    lastSyncStatus: row.last_standby_sync_status,
    lastSyncError: row.last_standby_sync_error,
  };
}

export function parseLastTransfer(json: string | null): PanelTransferSummary | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as PanelTransferSummary;
  } catch {
    return null;
  }
}