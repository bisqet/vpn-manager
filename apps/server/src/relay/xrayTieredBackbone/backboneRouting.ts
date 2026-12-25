import type { BackboneTierId } from "./tiers";
import { isCdnBackboneTier, tierProbeNumber } from "./tiers";

export type BackboneLadderDoc = {
  tiers: string[];
  forwardInboundTags?: string[];
};

/** Rules the watchdog owns (probe tiers, active probe, forwards). Emitted as a separate Xray config fragment. */
export function buildWatchdogRoutingRules(
  activeTier: string,
  doc: BackboneLadderDoc,
): Record<string, unknown>[] {
  const forwardTags = doc.forwardInboundTags ?? [];
  const rules: Record<string, unknown>[] = [];
  const tierNums: Record<string, number> = {
    "tier1-reality": 1,
    "tier2-xhttp-tls": 2,
    "tier3-hy2": 3,
    "tier4-tuic": 4,
    "tier5-reverse": 5,
  };
  for (const tier of doc.tiers) {
    if (tier === "tier6-cdn") continue;
    const n = tierNums[tier];
    if (!n) continue;
    rules.push({
      type: "field",
      inboundTag: [`probe-tier${n}-in`],
      outboundTag: tier,
      ruleTag: `probe-tier${n}`,
    });
  }
  rules.push({
    type: "field",
    inboundTag: ["active-probe-in"],
    outboundTag: activeTier,
    ruleTag: "active-probe-route",
  });
  rules.push({
    type: "field",
    inboundTag: forwardTags.length > 0 ? forwardTags : ["fwd-subs"],
    outboundTag: activeTier,
    ruleTag: "active-backbone",
  });
  return rules;
}

export function renderBackboneActiveRoutingJson(activeTier: string, doc: BackboneLadderDoc): string {
  const payload = {
    routing: {
      domainStrategy: "AsIs",
      rules: buildWatchdogRoutingRules(activeTier, doc),
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Probe inbound tags used in generated backbone.json (must match watchdog adrules). */
export function expectedProbeInboundTag(tier: BackboneTierId): string | null {
  const n = tierProbeNumber(tier);
  return n ? `probe-tier${n}-in` : null;
}

export function ladderIncludesTier(doc: BackboneLadderDoc, tier: BackboneTierId): boolean {
  return doc.tiers.includes(tier);
}

export function resolveRenderedActiveTier(
  ladder: BackboneTierId[],
  opts?: { persistedActiveTier?: string | null },
): BackboneTierId {
  const primary = ladder[0] ?? "tier5-reverse";
  const persisted = opts?.persistedActiveTier?.trim();
  if (persisted && ladder.includes(persisted as BackboneTierId)) {
    return persisted as BackboneTierId;
  }
  if (persisted === "tier6-cdn" && ladder.includes("tier6-cdn")) {
    return "tier6-cdn";
  }
  return primary;
}

export function probeableTiersFromDoc(doc: BackboneLadderDoc): string[] {
  return doc.tiers.filter((t) => !isCdnBackboneTier(t as BackboneTierId));
}