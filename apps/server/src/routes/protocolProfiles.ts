import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import { cdnProviderDisplayLabel } from "../relay/cdnFallback/labels";
import { cdnDeliveryDomainResolved } from "../relay/cdnFallback/schema";
import {
  loadChainEnabledRelayProfileKinds,
  resolveSelectedRelayProfileKinds,
} from "../relay/chainEnabledRelayProfiles";
import { listRelayProfileCatalog } from "../relay/relayProfileCatalog";
import { relayPairConfigSchema } from "../relay/types";
import type { RelayProfileKind } from "../relay/relayProfileNames";
import {
  computeAvailabilityPercent,
  countProbeOutcomes,
  parseProbeSampleRingJson,
} from "../observability/probeSampleRing";

type ChainUsageRow = {
  chain_id: number;
  chain_name: string;
  relay_pair_id: number;
  enabled_relay_profile_kinds: string | null;
  config_json: string;
};

export type ProtocolProfileChainRef = {
  id: number;
  name: string;
  cdnDeliveryDomain?: string | null;
  cdnProviderLabel?: string | null;
};

export function buildProtocolProfilesCatalog(db: Database) {
  const catalog = listRelayProfileCatalog();
  const usageRows = db
    .query<ChainUsageRow, []>(
      `SELECT
         c.id AS chain_id,
         c.name AS chain_name,
         rp.id AS relay_pair_id,
         c.enabled_relay_profile_kinds,
         rp.config_json
       FROM chains c
       JOIN chain_hops h0 ON h0.chain_id = c.id AND h0.position = 0
       JOIN chain_hops h1 ON h1.chain_id = c.id AND h1.position = 1
       JOIN relay_pairs rp ON rp.entry_profile_id = h0.vpn_profile_id AND rp.exit_profile_id = h1.vpn_profile_id
       WHERE (SELECT COUNT(*) FROM chain_hops hc WHERE hc.chain_id = c.id) = 2
       ORDER BY c.id ASC`,
    )
    .all();

  const chainsByKind = new Map<RelayProfileKind, ProtocolProfileChainRef[]>();
  for (const kind of catalog.map((c) => c.kind)) {
    chainsByKind.set(kind, []);
  }

  for (const row of usageRows) {
    const stored = loadChainEnabledRelayProfileKinds(db, row.chain_id);
    const selected = resolveSelectedRelayProfileKinds(stored);
    let config;
    try {
      config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    } catch {
      continue;
    }
    const effectiveCdn = effectiveCdnFallback(db, config);
    const cdnActive = Boolean(effectiveCdn);
    for (const kind of selected) {
      if (kind === "cdn" && !cdnActive) continue;
      const bucket = chainsByKind.get(kind);
      if (!bucket) continue;
      if (!bucket.some((c) => c.id === row.chain_id)) {
        const ref: ProtocolProfileChainRef = { id: row.chain_id, name: row.chain_name };
        if (kind === "cdn" && effectiveCdn) {
          ref.cdnDeliveryDomain = cdnDeliveryDomainResolved(effectiveCdn) ?? null;
          ref.cdnProviderLabel = cdnProviderDisplayLabel(effectiveCdn.provider);
        }
        bucket.push(ref);
      }
    }
  }

  const metricsRows = db
    .query<
      {
        relay_pair_id: number;
        profile_kind: string;
        probe_samples_json: string;
        last_probe_at: string | null;
        last_error: string | null;
      },
      []
    >(
      `SELECT relay_pair_id, profile_kind, probe_samples_json, last_probe_at, last_error
       FROM relay_distributed_profile_metrics`,
    )
    .all();

  const nowMs = Date.now();
  const healthByKind = new Map<
    RelayProfileKind,
    { probeOk24h: number; probeFail24h: number; availabilityPct24h: number | null; lastProbeAt: string | null }
  >();

  for (const entry of catalog) {
    let probeOk24h = 0;
    let probeFail24h = 0;
    let lastProbeAt: string | null = null;
    for (const m of metricsRows) {
      if (m.profile_kind !== entry.kind) continue;
      const ring = parseProbeSampleRingJson(m.probe_samples_json);
      const counts = countProbeOutcomes(ring, nowMs, 24 * 60 * 60 * 1000);
      probeOk24h += counts.ok;
      probeFail24h += counts.fail;
      if (m.last_probe_at && (!lastProbeAt || m.last_probe_at > lastProbeAt)) {
        lastProbeAt = m.last_probe_at;
      }
    }
    const combinedSamples = metricsRows
      .filter((m) => m.profile_kind === entry.kind)
      .flatMap((m) => parseProbeSampleRingJson(m.probe_samples_json));
    healthByKind.set(entry.kind, {
      probeOk24h,
      probeFail24h,
      availabilityPct24h: computeAvailabilityPercent(combinedSamples, nowMs, 24 * 60 * 60 * 1000),
      lastProbeAt,
    });
  }

  const profiles = catalog.map((entry) => {
    const health = healthByKind.get(entry.kind)!;
    return {
      ...entry,
      chains: chainsByKind.get(entry.kind) ?? [],
      health,
    };
  });

  return { profiles, collectedAt: new Date(nowMs).toISOString() };
}

export function protocolProfilesRoutes(db: Database): Hono {
  const app = new Hono();
  app.get("/", (c) => c.json(buildProtocolProfilesCatalog(db)));
  app.get("/catalog", (c) => c.json(buildProtocolProfilesCatalog(db)));
  return app;
}