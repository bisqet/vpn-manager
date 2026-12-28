import { activeCdnFallback } from "../cdnFallback/schema";
import type { RelayPairConfig } from "../types";
import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import { type BackboneTierId, BACKBONE_TIER_IDS, isCdnBackboneTier } from "./tiers";
import { tiersForEffectiveMode } from "./tierCatalog";
import { userSuppliedCustomTier2Domain } from "./tier2Domain";

export type BackboneLadderOpts = {
  /** When false, tier2 is omitted from the ladder (sslip issuance failed, no custom domain). */
  tier2Enabled?: boolean;
  /** When false, free2-vless-tls and free5-vless-grpc are omitted (isolated backbone TLS unavailable). */
  freeTlsTiersEnabled?: boolean;
};

/** Probeable tiers in failover priority (tier2 inserted after tier3-hy2 when enabled). */
const CORE_LADDER_HEAD: BackboneTierId[] = [
  "tier5-reverse",
  "tier3-hy2",
  "tier1-reality",
  "tier4-tuic",
];

export function buildDefaultBackboneLadder(
  config: RelayPairConfig,
  opts?: BackboneLadderOpts,
): BackboneTierId[] {
  return buildBackboneLadderForMode(config, "censored", opts);
}

export function buildBackboneLadderForMode(
  config: RelayPairConfig,
  mode: EffectiveBackboneNetworkMode,
  opts?: BackboneLadderOpts,
): BackboneTierId[] {
  const tier2On = opts?.tier2Enabled !== false;
  return tiersForEffectiveMode(mode, {
    tier2Enabled: tier2On,
    cdnEnabled: Boolean(activeCdnFallback(config)),
    freeTlsTiersEnabled: opts?.freeTlsTiersEnabled,
  });
}

export type BackboneLadderDoc = {
  tiers: BackboneTierId[];
  forwardInboundTags?: string[];
};

export function parseBackboneLadderDoc(raw: string): BackboneLadderDoc {
  const doc = JSON.parse(raw) as { tiers?: string[]; forwardInboundTags?: string[] };
  const tiers: BackboneTierId[] = [];
  for (const t of doc.tiers ?? []) {
    if ((BACKBONE_TIER_IDS as readonly string[]).includes(t)) {
      tiers.push(t as BackboneTierId);
    }
  }
  return { tiers, forwardInboundTags: doc.forwardInboundTags ?? [] };
}

export function parseBackboneLadderJson(raw: string): BackboneTierId[] {
  return parseBackboneLadderDoc(raw).tiers;
}

export function serializeBackboneLadder(ladder: BackboneTierId[], forwardInboundTags?: string[]): string {
  return `${JSON.stringify({ tiers: ladder, forwardInboundTags: forwardInboundTags ?? [] }, null, 2)}\n`;
}

/** Ladder after tier2 provisioning: omit tier2 when sslip failed and user did not supply a domain. */
export function ladderAfterTier2Provision(
  config: RelayPairConfig,
  tier2Ok: boolean,
): BackboneTierId[] {
  if (tier2Ok || userSuppliedCustomTier2Domain(config)) {
    return buildDefaultBackboneLadder(config, { tier2Enabled: tier2Ok });
  }
  return buildDefaultBackboneLadder(config, { tier2Enabled: false });
}

export function tierRank(ladder: BackboneTierId[], tier: BackboneTierId): number {
  return ladder.indexOf(tier);
}

export function higherPriorityProbeTiers(
  ladder: BackboneTierId[],
  active: BackboneTierId,
): BackboneTierId[] {
  const rank = tierRank(ladder, active);
  if (rank < 0) return [];
  return ladder.filter((t, i) => i < rank && !isCdnBackboneTier(t));
}