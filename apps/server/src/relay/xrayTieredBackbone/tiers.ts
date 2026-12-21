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