export const BACKBONE_TIER_IDS = [
  "tier1-reality",
  "tier2-xhttp-tls",
  "tier3-hy2",
  "tier4-tuic",
  "tier5-reverse",
  "tier6-cdn",
] as const;

export type BackboneTierId = (typeof BACKBONE_TIER_IDS)[number];

export function isCdnBackboneTier(id: BackboneTierId): boolean {
  return id === "tier6-cdn";
}

/** Tiers the watchdog may actively probe (never includes CDN). */
export function probeableBackboneTiers(ladder: BackboneTierId[]): BackboneTierId[] {
  return ladder.filter((t) => !isCdnBackboneTier(t));
}

const TIER_PROBE_NUM: Partial<Record<BackboneTierId, number>> = {
  "tier1-reality": 1,
  "tier2-xhttp-tls": 2,
  "tier3-hy2": 3,
  "tier4-tuic": 4,
  "tier5-reverse": 5,
};

export function tierProbeNumber(tier: BackboneTierId): number | null {
  return TIER_PROBE_NUM[tier] ?? null;
}

export function probeRuleTag(tier: BackboneTierId): string | null {
  const n = tierProbeNumber(tier);
  return n ? `probe-tier${n}` : null;
}

export function probeInboundTag(tier: BackboneTierId): string | null {
  const n = tierProbeNumber(tier);
  return n ? `probe-tier${n}-in` : null;
}

export const EXPECTED_PROBE_RULE_TAGS = [
  "probe-tier1",
  "probe-tier2",
  "probe-tier3",
  "probe-tier4",
  "probe-tier5",
  "active-backbone",
  "active-probe-route",
] as const;

/** Fixed probe-tier rule tags → outbound tags (independent of ladder priority order). */
export const PROBE_RULE_MAP: Record<(typeof EXPECTED_PROBE_RULE_TAGS)[number], BackboneTierId | null> = {
  "probe-tier1": "tier1-reality",
  "probe-tier2": "tier2-xhttp-tls",
  "probe-tier3": "tier3-hy2",
  "probe-tier4": "tier4-tuic",
  "probe-tier5": "tier5-reverse",
  "active-backbone": null,
  "active-probe-route": null,
};