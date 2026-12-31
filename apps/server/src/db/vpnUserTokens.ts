import type { Database } from "bun:sqlite";
import {
  decodeProtectedColumn,
  encodeProtectedColumn,
  hashTokenForLookup,
  requireFieldCodec,
} from "./fieldCodec";

const AAD_SUBSCRIPTION_TOKEN = "vpn_users.subscription_token";

export type VpnUserWithTokenRow = {
  id: string;
  name: string;
  subscription_token: string;
  enabled: number;
  upload_bytes: number;
  download_bytes: number;
  traffic_limit_bytes: number;
  expire_at: number;
  last_seen_at: string | null;
  online_connections: number;
  stats_updated_at: string | null;
  limit_blocked: number;
  created_at: string;
  updated_at: string;
};

type VpnUserStoredRow = Omit<VpnUserWithTokenRow, "subscription_token"> & {
  subscription_token: string;
  subscription_token_hash?: string | null;
};

function decodeUserToken(db: Database, stored: string): string {
  return decodeProtectedColumn(db, AAD_SUBSCRIPTION_TOKEN, stored)!;
}

export function mapVpnUserRowWithToken(db: Database, row: VpnUserStoredRow): VpnUserWithTokenRow {
  return {
    ...row,
    subscription_token: decodeUserToken(db, row.subscription_token),
  };
}

export function insertVpnUserWithToken(
  db: Database,
  input: {
    id: string;
    name: string;
    subscriptionToken: string;
    enabled: boolean;
    trafficLimitBytes?: number;
    expireAt?: number;
  },
): void {
  const encToken = encodeProtectedColumn(db, AAD_SUBSCRIPTION_TOKEN, input.subscriptionToken)!;
  const tokenHash = hashTokenForLookup(db, input.subscriptionToken);
  db.query(
    `INSERT INTO vpn_users (id, name, subscription_token, subscription_token_hash, enabled, traffic_limit_bytes, expire_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.name,
    encToken,
    tokenHash,
    input.enabled ? 1 : 0,
    input.trafficLimitBytes ?? 0,
    input.expireAt ?? 0,
  );
}

export function updateVpnUserSubscriptionToken(
  db: Database,
  userId: string,
  subscriptionToken: string,
): void {
  requireFieldCodec(db);
  const encToken = encodeProtectedColumn(db, AAD_SUBSCRIPTION_TOKEN, subscriptionToken)!;
  const tokenHash = hashTokenForLookup(db, subscriptionToken);
  db.query(
    `UPDATE vpn_users SET subscription_token = ?, subscription_token_hash = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(encToken, tokenHash, userId);
}

export function findVpnUserIdBySubscriptionToken(db: Database, token: string): string | null {
  requireFieldCodec(db);
  const hash = hashTokenForLookup(db, token);
  const row = db
    .query<{ id: string }, [string]>(
      "SELECT id FROM vpn_users WHERE subscription_token_hash = ?",
    )
    .get(hash);
  return row?.id ?? null;
}

export function getVpnUserWithTokenById(db: Database, userId: string): VpnUserWithTokenRow | null {
  const row = db
    .query<VpnUserStoredRow, [string]>(
      `SELECT id, name, subscription_token, enabled,
              upload_bytes, download_bytes, traffic_limit_bytes, expire_at,
              last_seen_at, online_connections, stats_updated_at, limit_blocked,
              created_at, updated_at
       FROM vpn_users WHERE id = ?`,
    )
    .get(userId);
  if (!row) return null;
  return mapVpnUserRowWithToken(db, row);
}

export function getVpnUserWithTokenBySubscriptionToken(
  db: Database,
  token: string,
): VpnUserWithTokenRow | null {
  const id = findVpnUserIdBySubscriptionToken(db, token);
  if (!id) return null;
  return getVpnUserWithTokenById(db, id);
}

export function listEnabledSubscriptionTokenStrings(db: Database): string[] {
  return listVpnUsersWithSubscriptionTokens(db)
    .filter((u) => u.enabled === 1)
    .map((u) => u.subscription_token);
}

export function listVpnUsersWithSubscriptionTokens(
  db: Database,
): { user_id: string; name: string; subscription_token: string; enabled: number }[] {
  const rows = db
    .query<
      { user_id: string; name: string; subscription_token: string; enabled: number },
      []
    >(
      `SELECT u.id AS user_id, u.name, u.subscription_token, u.enabled
       FROM vpn_users u`,
    )
    .all();
  return rows.map((r) => ({
    ...r,
    subscription_token: decodeUserToken(db, r.subscription_token),
  }));
}