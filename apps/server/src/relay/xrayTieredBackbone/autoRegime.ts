import type { BackboneTierId } from "./tiers";
import { isCensoredFamilyTier, isFreeFamilyTier } from "./tierCatalog";

export type AutoRegime = "FREE_PREFERRED" | "CENSORED_LATCHED";

export type AutoRegimeState = {
  regime: AutoRegime;
  /** Unix seconds when censored latched */
  latchedAt: number | null;
  /** Consecutive successful free-tier standby probes while latched */
  freeCleanProbeStreak: number;
  /** Last unix second a free-tier probe ran while latched */
  lastFreeProbeAt: number | null;
  /** Escalation level 0..3 → 24h, 72h, 7d, 14d */
  latchBackoffLevel: number;
  /** Unix sec of last successful unlatch */
  lastUnlatchedAt: number | null;
};

export const AUTO_UNLATCH_HOURS_DEFAULT = 24;
export const AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT = 900;
export const LATCH_BACKOFF_HOURS = [24, 72, 7 * 24, 14 * 24] as const;
export const LATCH_REBLOCK_WINDOW_SEC = 7 * 86400;

export function emptyAutoRegimeState(): AutoRegimeState {
  return {
    regime: "FREE_PREFERRED",
    latchedAt: null,
    freeCleanProbeStreak: 0,
    lastFreeProbeAt: null,
    latchBackoffLevel: 0,
    lastUnlatchedAt: null,
  };
}

export function requiredCleanProbeHours(level: number): number {
  const idx = Math.min(Math.max(level, 0), LATCH_BACKOFF_HOURS.length - 1);
  return LATCH_BACKOFF_HOURS[idx]!;
}

export function failoverCandidatesForRegime(
  regime: AutoRegime,
  orderedLadder: BackboneTierId[],
): BackboneTierId[] {
  const free = orderedLadder.filter((t) => isFreeFamilyTier(t));
  const censored = orderedLadder.filter((t) => isCensoredFamilyTier(t));
  if (regime === "CENSORED_LATCHED") {
    return [...censored, ...free];
  }
  return [...free, ...censored];
}

export function shouldDemoteToCensoredLatched(opts: {
  regime: AutoRegime;
  activeTier: BackboneTierId;
  activeFailed: boolean;
  anyCensoredTierSucceeded: boolean;
}): boolean {
  return (
    opts.regime === "FREE_PREFERRED" &&
    opts.activeFailed &&
    isFreeFamilyTier(opts.activeTier) &&
    opts.anyCensoredTierSucceeded
  );
}

export function recordFreeProbeWhileLatched(
  state: AutoRegimeState,
  ok: boolean,
  nowSec: number,
  probeIntervalSec: number,
): AutoRegimeState {
  if (state.regime !== "CENSORED_LATCHED") return state;
  if (state.lastFreeProbeAt != null && nowSec - state.lastFreeProbeAt < probeIntervalSec) {
    return state;
  }
  const next = { ...state, lastFreeProbeAt: nowSec };
  if (!ok) {
    next.freeCleanProbeStreak = 0;
    return next;
  }
  next.freeCleanProbeStreak += 1;
  return next;
}

export function maybePassiveUnlatch(
  state: AutoRegimeState,
  nowSec: number,
  autoUnlatchHours = AUTO_UNLATCH_HOURS_DEFAULT,
): { state: AutoRegimeState; unlatched: boolean } {
  if (state.regime !== "CENSORED_LATCHED") return { state, unlatched: false };
  const requiredHours = Math.max(autoUnlatchHours, requiredCleanProbeHours(state.latchBackoffLevel));
  const probesNeeded = Math.ceil((requiredHours * 3600) / AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT);
  if (state.freeCleanProbeStreak < probesNeeded) {
    return { state, unlatched: false };
  }
  const next: AutoRegimeState = {
    ...state,
    regime: "FREE_PREFERRED",
    latchedAt: null,
    freeCleanProbeStreak: 0,
    lastUnlatchedAt: nowSec,
  };
  return { state: next, unlatched: true };
}

export function escalateBackoffOnReblock(state: AutoRegimeState, nowSec: number): AutoRegimeState {
  if (state.lastUnlatchedAt == null) return state;
  if (nowSec - state.lastUnlatchedAt > LATCH_REBLOCK_WINDOW_SEC) return state;
  return {
    ...state,
    latchBackoffLevel: Math.min(state.latchBackoffLevel + 1, LATCH_BACKOFF_HOURS.length - 1),
  };
}