import type { Database } from "bun:sqlite";
import { decodeProtectedColumn, encodeProtectedColumn } from "../db/fieldCodec";

const AAD = "vpn_profile_mgmt_tunnels.client_uuid";

/** SQL column name for management-tunnel client UUID (keep references in this module only). */
export const MGMT_TUNNEL_CLIENT_UUID_COL = "client_uuid";

export function encodeMgmtTunnelClientUuid(db: Database, clientUuid: string): string {
  return encodeProtectedColumn(db, AAD, clientUuid)!;
}

export function decodeMgmtTunnelClientUuid(db: Database, stored: string): string {
  return decodeProtectedColumn(db, AAD, stored)!;
}

type StoredMgmtTunnelRow = {
  client_uuid: string;
};

export function decodeMgmtTunnelClientUuidField<T extends StoredMgmtTunnelRow>(
  db: Database,
  row: T,
): Omit<T, "client_uuid"> & { clientUuid: string } {
  const { client_uuid, ...rest } = row;
  return {
    ...rest,
    clientUuid: decodeMgmtTunnelClientUuid(db, client_uuid),
  };
}