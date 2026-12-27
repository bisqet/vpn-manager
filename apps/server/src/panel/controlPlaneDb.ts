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
  opts: { instanceId: string; epoch: number },
): PanelControlPlaneRow {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET
      instance_id = ?,
      role = 'primary',
      epoch = ?,
      standby_source_url = NULL,
      standby_target_profile_id = NULL,
      standby_panel_url = NULL,
      standby_panel_host = NULL,
      standby_panel_port = NULL,
      standby_source_profile_id = NULL,
      last_fenced_reason = NULL,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(opts.instanceId, opts.epoch);
  return getPanelControlPlane(db);
}

export function setStandbyMirrorConfig(db: Database, config: StandbyMirrorConfig): PanelControlPlaneRow {
  getPanelControlPlane(db);
  const interval = config.syncIntervalMin ?? 15;
  db.query(
    `UPDATE panel_control_plane SET
      standby_target_profile_id = ?,
      standby_panel_url = ?,
      standby_panel_host = ?,
      standby_panel_port = ?,
      standby_sync_interval_min = ?,
      last_standby_sync_at = NULL,
      last_standby_sync_status = NULL,
      last_standby_sync_error = NULL,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run(
    config.targetProfileId,
    config.panelUrl,
    config.panelHost,
    config.panelPort,
    interval,
  );
  return getPanelControlPlane(db);
}

export function clearStandbyMirrorConfig(db: Database): PanelControlPlaneRow {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET
      standby_target_profile_id = NULL,
      standby_panel_url = NULL,
      standby_panel_host = NULL,
      standby_panel_port = NULL,
      last_standby_sync_at = NULL,
      last_standby_sync_status = NULL,
      last_standby_sync_error = NULL,
      updated_at = datetime('now')
     WHERE id = 1`,
  ).run();
  return getPanelControlPlane(db);
}

export function recordStandbySyncResult(
  db: Database,
  result: { status: "ok" | "error"; error?: string | null },
): void {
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