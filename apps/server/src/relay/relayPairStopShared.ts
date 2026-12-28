import type { Database } from "bun:sqlite";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import type { RelayPairConfig } from "./types";

export function pairUsesSharedBackbone(configJson: string): boolean {
  try {
    const parsed = JSON.parse(configJson) as { shareBackbone?: boolean };
    return parsed.shareBackbone !== false;
  } catch {
    return true;
  }
}

export const RELAY_CDN_STOP_MARKER_DIR = "/var/lib/vpn-manager-relay/cdn-stopped";

export function cdnStopMarkerPath(serviceName: string): string {
  const safe = serviceName.replace(/[^a-z0-9_-]/gi, "");
  return `${RELAY_CDN_STOP_MARKER_DIR}/${safe}.marker`;
}

export function cdnServiceInUseByOthers(
  db: Database,
  opts: {
    relayPairId: number;
    exitProfileId: number;
    serviceName: string;
  },
): boolean {
  const pairs = db
    .query<{ id: number; config_json: string; stopped_at: string | null }, [number, number]>(
      `SELECT id, config_json, stopped_at FROM relay_pairs
       WHERE exit_profile_id = ? AND id <> ? AND apply_status <> 'removed' AND stopped_at IS NULL`,
    )
    .all(opts.exitProfileId, opts.relayPairId);
  for (const row of pairs) {
    const cfg = JSON.parse(row.config_json) as RelayPairConfig;
    const cdn = effectiveCdnFallback(db, cfg);
    const name = cdn?.serviceName?.trim();
    if (name && name === opts.serviceName) return true;
  }
  const endpoints = db
    .query<{ service_name: string }, [number, string]>(
      `SELECT service_name FROM cdn_endpoints
       WHERE origin_profile_id = ? AND service_name = ?`,
    )
    .all(opts.exitProfileId, opts.serviceName);
  return endpoints.length > 0;
}

export function exitProfileHasCdnEndpoint(db: Database, exitProfileId: number): boolean {
  const row = db
    .query<{ ok: number }, [number]>(
      "SELECT 1 AS ok FROM cdn_endpoints WHERE origin_profile_id = ? LIMIT 1",
    )
    .get(exitProfileId);
  return row != null;
}

export function otherExitPairHasActiveCdn(
  db: Database,
  exitProfileId: number,
  excludePairId: number,
): boolean {
  const pairs = db
    .query<{ config_json: string }, [number, number]>(
      `SELECT config_json FROM relay_pairs
       WHERE exit_profile_id = ? AND id <> ? AND apply_status <> 'removed' AND stopped_at IS NULL`,
    )
    .all(exitProfileId, excludePairId);
  for (const row of pairs) {
    const cfg = JSON.parse(row.config_json) as RelayPairConfig;
    if (effectiveCdnFallback(db, cfg)) return true;
  }
  return false;
}

export function listChainsSharingRelayPair(
  db: Database,
  _relayPairId: number,
  entryProfileId: number,
  exitProfileId: number,
  excludeChainId?: number,
): string[] {
  return db
    .query<{ name: string }, [number, number, number | null, number | null]>(
      `SELECT DISTINCT c.name
       FROM chains c
       INNER JOIN chain_hops h0 ON h0.chain_id = c.id AND h0.position = 0
       INNER JOIN chain_hops h1 ON h1.chain_id = c.id AND h1.position = 1
       WHERE h0.vpn_profile_id = ? AND h1.vpn_profile_id = ?
         AND (SELECT COUNT(*) FROM chain_hops ch WHERE ch.chain_id = c.id) = 2
         AND (? IS NULL OR c.id <> ?)
       ORDER BY c.name ASC`,
    )
    .all(entryProfileId, exitProfileId, excludeChainId ?? null, excludeChainId ?? null)
    .map((r) => r.name);
}