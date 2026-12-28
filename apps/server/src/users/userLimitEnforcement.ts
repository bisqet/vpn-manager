import type { Database } from "bun:sqlite";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import type { SshExecFn } from "../vpn/sshExec";
import { findRelayPairForChain, syncRelayPairMutation } from "./userProvisioning";

export type UserLimitRow = {
  id: string;
  enabled: number;
  upload_bytes: number;
  download_bytes: number;
  traffic_limit_bytes: number;
  expire_at: number;
  limit_blocked: number;
};

export type UserLimitBlockReason = "expired" | "over_limit";

export function userLimitBlockReason(
  row: Pick<
    UserLimitRow,
    "upload_bytes" | "download_bytes" | "traffic_limit_bytes" | "expire_at"
  >,
  nowSec = Math.floor(Date.now() / 1000),
): UserLimitBlockReason | null {
  if (row.expire_at > 0 && row.expire_at <= nowSec) return "expired";
  const totalUsed = (row.upload_bytes ?? 0) + (row.download_bytes ?? 0);
  if (row.traffic_limit_bytes > 0 && totalUsed >= row.traffic_limit_bytes) return "over_limit";
  return null;
}

type PendingLimitSyncRow = {
  sub_id: number;
  disabled: number;
  chain_id: number;
};

const DEPLOY_BACKOFF_MS = 10 * 60 * 1000;
const deployBackoffUntil = new Map<number, number>();
let reconcileMutex: Promise<void> = Promise.resolve();

function loadUserLimitRows(db: Database, userId?: string): UserLimitRow[] {
  if (userId) {
    const row = db
      .query<UserLimitRow, [string]>(
        `SELECT id, enabled, upload_bytes, download_bytes, traffic_limit_bytes, expire_at, limit_blocked
         FROM vpn_users WHERE id = ?`,
      )
      .get(userId);
    return row ? [row] : [];
  }
  return db
    .query<UserLimitRow, []>(
      `SELECT id, enabled, upload_bytes, download_bytes, traffic_limit_bytes, expire_at, limit_blocked
       FROM vpn_users ORDER BY id ASC`,
    )
    .all();
}

function applyUserLimitTransitions(db: Database, rows: UserLimitRow[], nowSec: number): void {
  const tx = db.transaction(() => {
    for (const user of rows) {
      const reason = userLimitBlockReason(user, nowSec);
      const desiredBlocked = reason !== null;
      if (
        !desiredBlocked &&
        user.limit_blocked === 0 &&
        user.traffic_limit_bytes === 0 &&
        user.expire_at === 0
      ) {
        continue;
      }
      if (desiredBlocked === (user.limit_blocked === 1)) continue;

      db.query(
        "UPDATE vpn_users SET limit_blocked = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(desiredBlocked ? 1 : 0, user.id);

      if (user.enabled === 1) {
        const linkedSubs = db
          .query<{ id: number }, [string]>(
            `SELECT relay_subscriber_id AS id FROM vpn_user_chains
             WHERE user_id = ? AND relay_subscriber_id IS NOT NULL`,
          )
          .all(user.id);
        for (const sub of linkedSubs) {
          deployBackoffUntil.delete(sub.id);
        }
        db.query(
          `UPDATE relay_subscribers
           SET disabled = ?, limit_sync_pending = 1, updated_at = datetime('now')
           WHERE id IN (
             SELECT relay_subscriber_id FROM vpn_user_chains
             WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
           )`,
        ).run(desiredBlocked ? 1 : 0, user.id);
      }
    }
  });
  tx();
}

function listPendingLimitSyncRows(db: Database, userId?: string): PendingLimitSyncRow[] {
  if (userId) {
    return db
      .query<PendingLimitSyncRow, [string]>(
        `SELECT rs.id AS sub_id, rs.disabled, vuc.chain_id
         FROM relay_subscribers rs
         JOIN vpn_user_chains vuc ON vuc.relay_subscriber_id = rs.id
         JOIN relay_pairs rp ON rp.id = rs.relay_pair_id
         WHERE rs.limit_sync_pending = 1
           AND rp.apply_status = 'applied'
           AND rp.stopped_at IS NULL
           AND vuc.user_id = ?`,
      )
      .all(userId);
  }
  return db
    .query<PendingLimitSyncRow, []>(
      `SELECT rs.id AS sub_id, rs.disabled, vuc.chain_id
       FROM relay_subscribers rs
       JOIN vpn_user_chains vuc ON vuc.relay_subscriber_id = rs.id
       JOIN relay_pairs rp ON rp.id = rs.relay_pair_id
       WHERE rs.limit_sync_pending = 1
         AND rp.apply_status = 'applied'
         AND rp.stopped_at IS NULL`,
    )
    .all();
}

async function deployPendingLimitSyncs(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId?: string;
}): Promise<void> {
  const { db, masterKey, sshExec, userId } = input;
  if (!sshExec) return;

  const now = Date.now();
  const pending = listPendingLimitSyncRows(db, userId);

  for (const row of pending) {
    const backoffUntil = deployBackoffUntil.get(row.sub_id) ?? 0;
    if (now < backoffUntil) continue;

    const pair = findRelayPairForChain(db, row.chain_id);
    if (!pair) continue;

    const enabled = row.disabled === 0;
    const result = await syncRelayPairMutation({
      db,
      masterKey,
      sshExec,
      pair,
      mutation: { kind: "disable", subId: row.sub_id, enabled },
    });

    if (result.status === "synced") {
      deployBackoffUntil.delete(row.sub_id);
      const deployedDisabled = enabled ? 0 : 1;
      db.query(
        "UPDATE relay_subscribers SET limit_sync_pending = 0, updated_at = datetime('now') WHERE id = ? AND disabled = ?",
      ).run(row.sub_id, deployedDisabled);
    } else if (result.status === "error") {
      deployBackoffUntil.set(row.sub_id, now + DEPLOY_BACKOFF_MS);
    }
  }
}

function runReconcileInner(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId?: string;
  deferRelayApply?: boolean;
}): Promise<void> {
  const { db, masterKey, sshExec, userId, deferRelayApply } = input;
  if (!isPrimaryPanel(db)) {
    return Promise.resolve();
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const users = loadUserLimitRows(db, userId);
  applyUserLimitTransitions(db, users, nowSec);

  const deploy = () => deployPendingLimitSyncs({ db, masterKey, sshExec, userId });

  if (deferRelayApply) {
    const chained = reconcileMutex.then(() => deploy(), () => deploy());
    reconcileMutex = chained.then(
      () => {},
      () => {},
    );
    return Promise.resolve();
  }

  return deploy();
}

export async function reconcileUserLimits(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId?: string;
  deferRelayApply?: boolean;
}): Promise<void> {
  const work = () => runReconcileInner(input);
  const next = reconcileMutex.then(work, work);
  reconcileMutex = next.then(
    () => {},
    () => {},
  );
  await next;
}

export function resetUserLimitEnforcementStateForTests(): void {
  deployBackoffUntil.clear();
  reconcileMutex = Promise.resolve();
}

export function setLimitDeployBackoffForTests(subId: number, untilMs: number): void {
  deployBackoffUntil.set(subId, untilMs);
}

export function getLimitDeployBackoffForTests(subId: number): number | undefined {
  return deployBackoffUntil.get(subId);
}