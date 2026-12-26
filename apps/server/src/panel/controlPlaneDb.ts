import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

export type PanelRole = "primary" | "standby";

export type PanelControlPlaneRow = {
  id: number;
  instance_id: string;
  role: PanelRole;
  epoch: number;
  standby_source_url: string | null;
  last_fenced_at: string | null;
  last_fenced_reason: string | null;
  standby_target_profile_id: number | null;
  last_transfer_json: string | null;
  updated_at: string;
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

export function setStandbyTargetProfile(db: Database, profileId: number | null): void {
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET standby_target_profile_id = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(profileId);
}

export function parseLastTransfer(json: string | null): PanelTransferSummary | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as PanelTransferSummary;
  } catch {
    return null;
  }
}