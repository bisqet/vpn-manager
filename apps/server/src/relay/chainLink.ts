import type { Database } from "bun:sqlite";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import {
  loadChainEnabledRelayProfileKinds,
  resolveSelectedRelayProfileKinds,
} from "./chainEnabledRelayProfiles";
import { ALL_RELAY_PROFILE_KINDS } from "./relayProfileCatalog";
import { PROFILE_LABELS, resolveSidecarTls } from "./relayProfileNames";
import { pairNamespace, backboneNamespace } from "./isolation";
import { clientEntryPort } from "./relayProfilePorts";
import { relayPairConfigSchema, type RelayApplyStatus, type RelayHealthSnapshot } from "./types";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { relayPairStopIncomplete } from "./relayPairStopTypes";
import { getHostSni443Front, getPairSniAllocations } from "./sni443/hostSni443Db";

export type ChainRelaySummary = {
  relayPairId: number;
  name: string;
  applyStatus: RelayApplyStatus;
  backboneActive: "v4" | "v6" | null;
  health: RelayHealthSnapshot;
  lastApplyError: string | null;
  lastApplyAt: string | null;
  stoppedAt: string | null;
  stopIncomplete: boolean;
  subscriberCount: number;
  cdnFallbackEnabled: boolean;
  cdnProvider: string | null;
  cdnDeliveryDomain: string | null;
  cdnXhttpPath: string | null;
  cdnEndpointId: number | null;
  profileNamePrefix: string;
  xrealityEntryPort: number;
  sidecarTls: {
    verified: boolean;
    domain: string | null;
    certPath: string | null;
    keyPath: string | null;
    entryCertPath: string | null;
    entryKeyPath: string | null;
  };
  protocols: string[];
  shareBackbone: boolean | null;
  backboneNetworkMode: "inherit" | "auto" | "free" | "censored";
  effectiveBackboneMode: "auto" | "free" | "censored";
  pairNamespace: string | null;
  allocatedPorts: {
    entry: Record<string, number>;
    exit: Record<string, number>;
  } | null;
  /** Active legacy→isolated conversion state machine on this pair. */
  legacyConversionActive: boolean;
  sni443?: {
    enabled: boolean;
    allocated: Record<string, string>;
    entryFrontEnabled: boolean;
  };
};

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function ipToSslipIo(host: string): string {
  const trimmed = host.trim();
  if (IPV4_RE.test(trimmed)) {
    return `${trimmed.replaceAll(".", "-")}.sslip.io`;
  }
  return trimmed;
}

export function deriveProfileNamePrefix(exitLabel: string, chainName: string): string {
  const candidate = exitLabel.trim() || chainName.trim() || "Relay";
  return candidate.slice(0, 32);
}

export function findTwoHopChainId(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
): number | null {
  const row = db
    .query<{ chain_id: number }, [number, number]>(
      `SELECT h0.chain_id
       FROM chain_hops h0
       JOIN chain_hops h1 ON h1.chain_id = h0.chain_id
       WHERE h0.position = 0 AND h0.vpn_profile_id = ?
         AND h1.position = 1 AND h1.vpn_profile_id = ?
         AND (SELECT COUNT(*) FROM chain_hops hc WHERE hc.chain_id = h0.chain_id) = 2
       ORDER BY h0.chain_id ASC
       LIMIT 1`,
    )
    .get(entryProfileId, exitProfileId);
  return row ? row.chain_id : null;
}

export function ensureChainForRelayPair(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
  name: string,
): number {
  const existing = findTwoHopChainId(db, entryProfileId, exitProfileId);
  if (existing !== null) {
    return existing;
  }

  const trimmedName = name.trim() || "Relay chain";
  const chainResult = db.query("INSERT INTO chains (name) VALUES (?)").run(trimmedName);
  const chainId = Number(chainResult.lastInsertRowid);

  const hop0 = db
    .query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)")
    .run(chainId, entryProfileId);
  const hop1 = db
    .query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)")
    .run(chainId, exitProfileId);

  db.query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)").run(
    `${trimmedName} hop 0`,
    Number(hop0.lastInsertRowid),
    "use_chain",
  );
  db.query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)").run(
    `${trimmedName} hop 1`,
    Number(hop1.lastInsertRowid),
    "direct",
  );

  return chainId;
}

export function backfillChainsForRelayPairs(db: Database): void {
  const hasChainsTable = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chains'",
    )
    .get();
  if (!hasChainsTable) {
    return;
  }

  const pairs = db
    .query<{ id: number; name: string; entry_profile_id: number; exit_profile_id: number }, []>(
      "SELECT id, name, entry_profile_id, exit_profile_id FROM relay_pairs ORDER BY id ASC",
    )
    .all();

  for (const pair of pairs) {
    ensureChainForRelayPair(db, pair.entry_profile_id, pair.exit_profile_id, pair.name);
  }
}

type RelayPairSummaryRow = {
  id: number;
  name: string;
  config_json: string;
  apply_status: string;
  backbone_active: string | null;
  health_json: string | null;
  last_apply_error: string | null;
  last_apply_at: string | null;
  stopped_at: string | null;
  stopped_units_json: string | null;
};

export function buildChainRelaySummary(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
  chainId?: number,
): ChainRelaySummary | null {
  const hasRelayTable = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_pairs'",
    )
    .get();
  if (!hasRelayTable) {
    return null;
  }

  const row = db
    .query<RelayPairSummaryRow, [number, number]>(
      `SELECT id, name, config_json, apply_status, backbone_active, health_json, last_apply_error, last_apply_at, stopped_at, stopped_units_json
       FROM relay_pairs
       WHERE entry_profile_id = ? AND exit_profile_id = ?`,
    )
    .get(entryProfileId, exitProfileId);

  if (!row) {
    return null;
  }

  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  const activeCdn = effectiveCdnFallback(db, config);
  const subCountRow = db
    .query<{ count: number }, [number]>(
      "SELECT COUNT(*) AS count FROM relay_subscribers WHERE relay_pair_id = ?",
    )
    .get(row.id);

  let health: RelayHealthSnapshot;
  if (row.health_json) {
    health = JSON.parse(row.health_json) as RelayHealthSnapshot;
  } else {
    health = {
      backboneActive: (row.backbone_active as "v4" | "v6") ?? null,
      backboneV4Healthy: null,
      backboneV6Healthy: null,
      lastCheckedAt: null,
      detail: row.last_apply_error,
    };
  }

  const tls = resolveSidecarTls(config);
  const storedKinds = chainId === undefined ? null : loadChainEnabledRelayProfileKinds(db, chainId);
  const selected = resolveSelectedRelayProfileKinds(storedKinds);
  const protocols: string[] = [];
  for (const kind of ALL_RELAY_PROFILE_KINDS) {
    if (!selected.has(kind)) continue;
    if (kind === "cdn" && !activeCdn) continue;
    protocols.push(PROFILE_LABELS[kind]);
  }
  const xrealityEntryPort = clientEntryPort(config, "xreality", 2083);
  const shareBackbone = config.shareBackbone ?? null;
  const pairNs = pairNamespace(row.id);
  const bbNs =
    shareBackbone != null
      ? backboneNamespace({
          pairId: row.id,
          entryProfileId,
          exitProfileId,
          shareBackbone: shareBackbone ?? true,
        })
      : null;
  const allocatedPorts = config.allocatedPorts
    ? {
        entry: Object.fromEntries(
          Object.entries(config.allocatedPorts.entry).map(([k, v]) => [k, v.port]),
        ),
        exit: Object.fromEntries(
          Object.entries(config.allocatedPorts.exit).map(([k, v]) => [k, v.port]),
        ),
      }
    : null;

  return {
    relayPairId: row.id,
    name: row.name,
    applyStatus: row.apply_status as RelayApplyStatus,
    backboneActive: (row.backbone_active as "v4" | "v6") ?? null,
    health,
    lastApplyError: row.last_apply_error,
    lastApplyAt: row.last_apply_at,
    stoppedAt: row.stopped_at,
    stopIncomplete: relayPairStopIncomplete(row.stopped_at, row.stopped_units_json),
    subscriberCount: subCountRow?.count ?? 0,
    cdnFallbackEnabled: Boolean(activeCdn),
    cdnProvider: config.cdnFallback?.provider ?? null,
    cdnDeliveryDomain: config.cdnFallback?.deliveryDomain ?? null,
    cdnXhttpPath: activeCdn?.xhttpPath ?? config.cdnFallback?.xhttpPath ?? null,
    cdnEndpointId: config.cdnEndpointId ?? null,
    profileNamePrefix: config.profileNamePrefix ?? "De-frankfurt",
    xrealityEntryPort,
    sidecarTls: {
      verified: Boolean(config.sidecarTls?.verified),
      domain: config.sidecarTls?.domain ?? null,
      certPath: config.sidecarTls?.certPath ?? null,
      keyPath: config.sidecarTls?.keyPath ?? null,
      entryCertPath: config.sidecarTls?.entryCertPath ?? null,
      entryKeyPath: config.sidecarTls?.entryKeyPath ?? null,
    },
    protocols,
    shareBackbone,
    backboneNetworkMode: config.backboneNetworkMode ?? "inherit",
    effectiveBackboneMode: resolvePairEffectiveBackboneMode(db, entryProfileId, exitProfileId, config),
    pairNamespace: bbNs ?? pairNs,
    allocatedPorts,
    legacyConversionActive: Boolean(config.legacyConversion),
    ...(config.sni443?.enabled || getHostSni443Front(db, entryProfileId)?.enabled
      ? {
          sni443: {
            enabled: Boolean(config.sni443?.enabled),
            allocated: {
              ...getPairSniAllocations(db, row.id),
              ...(config.sni443?.allocated ?? {}),
            },
            entryFrontEnabled: Boolean(getHostSni443Front(db, entryProfileId)?.enabled),
          },
        }
      : {}),
  };
}
