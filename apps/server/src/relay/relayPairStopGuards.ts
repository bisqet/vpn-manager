import type { Database } from "bun:sqlite";
import { isIsolatedRelayPair } from "./isolatedRelay";
import type { RelayPairConfig } from "./types";
import { pairUsesSharedBackbone } from "./relayPairStopShared";

export type RelayPairMutationBlockReason =
  | "applying"
  | "tearing_down"
  | "not_applied"
  | "removed"
  | "chain_stopped"
  | "legacy_shared_host";

export function relayPairStoppedAt(db: Database, relayPairId: number): string | null {
  const row = db
    .query<{ stopped_at: string | null }, [number]>("SELECT stopped_at FROM relay_pairs WHERE id = ?")
    .get(relayPairId);
  return row?.stopped_at ?? null;
}

export function isRelayPairStopped(db: Database, relayPairId: number): boolean {
  return relayPairStoppedAt(db, relayPairId) != null;
}

export function relayPairBusyStatus(
  applyStatus: string,
): "applying" | "tearing_down" | null {
  if (applyStatus === "applying") return "applying";
  if (applyStatus === "tearing_down") return "tearing_down";
  return null;
}

export function stopPreconditionReason(input: {
  applyStatus: string;
  lastApplyAt: string | null;
}): RelayPairMutationBlockReason | null {
  const busy = relayPairBusyStatus(input.applyStatus);
  if (busy) return busy;
  if (input.applyStatus === "removed") return "removed";
  if (!input.lastApplyAt) return "not_applied";
  return null;
}

function profileHosts(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
): { entryHost: string; exitHost: string } | null {
  const hosts = db
    .query<{ id: number; host: string }, [number, number]>(
      `SELECT id, host FROM vpn_profiles WHERE id IN (?, ?)`,
    )
    .all(entryProfileId, exitProfileId);
  const byId = new Map(hosts.map((h) => [h.id, h.host]));
  const entryHost = byId.get(entryProfileId);
  const exitHost = byId.get(exitProfileId);
  if (!entryHost || !exitHost) return null;
  return { entryHost, exitHost };
}

export function countLegacyHostSharingPeers(
  db: Database,
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
  config: RelayPairConfig,
): number {
  if (isIsolatedRelayPair(config)) return 0;
  const ours = profileHosts(db, entryProfileId, exitProfileId);
  if (!ours) return 0;
  const ourHostSet = new Set([ours.entryHost, ours.exitHost]);
  const rows = db
    .query<
      { id: number; config_json: string; entry_host: string; exit_host: string },
      [number]
    >(
      `SELECT rp.id, rp.config_json, e.host AS entry_host, x.host AS exit_host
       FROM relay_pairs rp
       JOIN vpn_profiles e ON e.id = rp.entry_profile_id
       JOIN vpn_profiles x ON x.id = rp.exit_profile_id
       WHERE rp.id <> ? AND rp.apply_status <> 'removed'`,
    )
    .all(pairId);
  let peers = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.config_json) as RelayPairConfig;
      if (isIsolatedRelayPair(parsed)) continue;
    } catch {
      /* legacy peer */
    }
    if (ourHostSet.has(row.entry_host) || ourHostSet.has(row.exit_host)) {
      peers += 1;
    }
  }
  return peers;
}

export function countNonStoppedSharedBackbonePeers(
  db: Database,
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
): number {
  const rows = db
    .query<{ id: number; config_json: string; stopped_at: string | null }, [number, number, number]>(
      `SELECT id, config_json, stopped_at FROM relay_pairs
       WHERE entry_profile_id = ? AND exit_profile_id = ? AND id <> ?
         AND apply_status <> 'removed' AND stopped_at IS NULL`,
    )
    .all(entryProfileId, exitProfileId, pairId);
  let peers = 0;
  for (const row of rows) {
    if (pairUsesSharedBackbone(row.config_json)) peers += 1;
  }
  return peers;
}