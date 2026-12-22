import { activeCdnFallback } from "../cdnFallback/schema";
import type { RelayPairConfig } from "../types";
import { type BackboneTierId, BACKBONE_TIER_IDS, isCdnBackboneTier } from "./tiers";
import { userSuppliedCustomTier2Domain } from "./tier2Domain";

export type BackboneLadderOpts = {
  /** When false, tier2 is omitted from the ladder (sslip issuance failed, no custom domain). */
  tier2Enabled?: boolean;
};

/** Probeable tiers in failover priority (tier2 inserted after tier1-reality when enabled). */
const CORE_LADDER_HEAD: BackboneTierId[] = [
  "tier5-reverse",
  "tier4-tuic",
  "tier3-hy2",
  "tier1-reality",
];

export function buildDefaultBackboneLadder(
  config: RelayPairConfig,
  opts?: BackboneLadderOpts,
): BackboneTierId[] {
  const ladder: BackboneTierId[] = [...CORE_LADDER_HEAD];

  const tier2On = opts?.tier2Enabled !== false;
  if (tier2On) {
    const afterReality = ladder.indexOf("tier1-reality");
    ladder.splice(afterReality + 1, 0, "tier2-xhttp-tls");
  }

  if (activeCdnFallback(config)) {
    ladder.push("tier6-cdn");
  }

  return ladder;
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