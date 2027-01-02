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
  for (const tier of doc.tiers) {
    if (isCdnBackboneTier(tier as BackboneTierId)) continue;
    const n = tierProbeNumber(tier as BackboneTierId);
    if (n == null) continue;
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

/** Keep watchdog's current tier on render when it is still healthy (avoid noop apply backbone restarts). */
export function resolvePersistedHealthyActiveTier(
  ladder: BackboneTierId[],
  opts: { activeTierFileContent?: string | null; stateJson?: string | null },
): BackboneTierId | null {
  const fromFile = opts.activeTierFileContent?.trim();
  if (!fromFile || !ladder.includes(fromFile as BackboneTierId)) {
    return null;
  }
  const tier = fromFile as BackboneTierId;
  const raw = opts.stateJson?.trim();
  if (!raw) {
    return tier;
  }
  try {
    const state = JSON.parse(raw) as {
      open_outage_started_at?: string | null;
      tier_stats?: Record<string, { active_failures?: number; probe_ok?: number; probe_fail?: number }>;
    };
    if (state.open_outage_started_at) {
      return null;
    }
    const stats = state.tier_stats?.[tier];
    if (stats != null && Number(stats.active_failures ?? 0) > 0) {
      return null;
    }
    const fails = Number(stats?.probe_fail ?? 0);
    const oks = Number(stats?.probe_ok ?? 0);
    if (oks + fails > 0 && fails > oks) {
      return null;
    }
    return tier;
  } catch {
    return tier;
  }
}

export function probeableTiersFromDoc(doc: BackboneLadderDoc): string[] {
  return doc.tiers.filter((t) => !isCdnBackboneTier(t as BackboneTierId));
}