import type { Database } from "bun:sqlite";
import { decodeProtectedColumn, encodeProtectedColumn } from "../db/fieldCodec";
import type { CdnEndpointRow } from "./schema";

const AAD_EDGE = "cdn_endpoints.edge_token_hex";
const AAD_VLESS_DEC = "cdn_endpoints.vlessenc_server_decryption";

export const CDN_ENDPOINT_EDGE_TOKEN_COL = "edge_token_hex";
export const CDN_ENDPOINT_VLESS_DEC_COL = "vlessenc_server_decryption";

export function decodeCdnEndpointRow(db: Database, row: CdnEndpointRow): CdnEndpointRow {
  return {
    ...row,
    edge_token_hex: decodeProtectedColumn(db, AAD_EDGE, row.edge_token_hex)!,
    vlessenc_server_decryption: decodeProtectedColumn(db, AAD_VLESS_DEC, row.vlessenc_server_decryption)!,
  };
}

export function encodeCdnEndpointSecretsForStorage(
  db: Database,
  secrets: {
    edgeTokenHex: string;
    vlessencServerDecryption: string;
  },
): { edge_token_hex: string; vlessenc_server_decryption: string } {
  return {
    edge_token_hex: encodeProtectedColumn(db, AAD_EDGE, secrets.edgeTokenHex)!,
    vlessenc_server_decryption: encodeProtectedColumn(
      db,
      AAD_VLESS_DEC,
      secrets.vlessencServerDecryption,
    )!,
  };
}