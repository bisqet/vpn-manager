import type { BackboneTierId } from "./tiers";
import { isCdnBackboneTier } from "./tiers";
import {
  BACKBONE_STABILITY_FAIL_HALF_LIFE_SEC,
  BACKBONE_STABILITY_SWITCH_COOLDOWN_SEC,
  BACKBONE_STABILITY_SWITCH_MARGIN,
} from "./constants";

export type TierStabilityRecord = {
  probe_ok: number;
  probe_fail: number;
  active_failures: number;
  last_fail_at: string | null;
  last_ok_at: string | null;
  latency_ewma_ms: number | null;
  last_standby_probe_at: string | null;
};

export type BackboneStabilityState = {
  tier_stats?: Partial<Record<string, TierStabilityRecord>>;
  dynamic_rank?: string[];
  last_stability_switch_at?: string | null;
  standby_probe_index?: number;
};

export function emptyTierStabilityRecord(): TierStabilityRecord {
  return {
    probe_ok: 0,
    probe_fail: 0,
    active_failures: 0,
    last_fail_at: null,
    last_ok_at: null,
    latency_ewma_ms: null,
    last_standby_probe_at: null,
  };
}

export function normalizeTierStats(
  raw: Partial<Record<string, Partial<TierStabilityRecord>>> | undefined,
  directTiers: BackboneTierId[],
): Record<string, TierStabilityRecord> {
  const out: Record<string, TierStabilityRecord> = {};
  for (const tier of directTiers) {
    const src = raw?.[tier];
    out[tier] = {
      ...emptyTierStabilityRecord(),
      ...src,
      probe_ok: Math.max(0, Number(src?.probe_ok ?? 0)),
      probe_fail: Math.max(0, Number(src?.probe_fail ?? 0)),
      active_failures: Math.max(0, Number(src?.active_failures ?? 0)),
    };
  }
  return out;
}

/** Soft cap probe counters so state.json stays bounded. */
export function decayTierStabilityCounters(
  stats: TierStabilityRecord,
  factor = 0.995,
): TierStabilityRecord {
  return {
    ...stats,
    probe_ok: stats.probe_ok * factor,
    probe_fail: stats.probe_fail * factor,
    active_failures: stats.active_failures * factor,
  };
}

export function recordTierProbe(
  stats: TierStabilityRecord,
  ok: boolean,
  latencyMs: number | null,
  nowIso: string,
): TierStabilityRecord {
  const next = decayTierStabilityCounters({ ...stats });
  if (ok) {
    next.probe_ok += 1;
    next.last_ok_at = nowIso;
    if (latencyMs != null && Number.isFinite(latencyMs)) {
      const prev = next.latency_ewma_ms;
      next.latency_ewma_ms = prev == null ? latencyMs : prev * 0.8 + latencyMs * 0.2;
    }
  } else {
    next.probe_fail += 1;
    next.last_fail_at = nowIso;
  }
  return next;
}

export function recordActiveTierFailure(
  stats: TierStabilityRecord,
  nowIso: string,
): TierStabilityRecord {
  const next = { ...stats, active_failures: stats.active_failures + 1, last_fail_at: nowIso };
  return next;
}

export function defaultLadderRank(tier: BackboneTierId, defaultLadder: BackboneTierId[]): number {
  const i = defaultLadder.indexOf(tier);
  return i >= 0 ? i : 999;
}

export function scoreTierStability(
  tier: BackboneTierId,
  stats: TierStabilityRecord,
  defaultLadder: BackboneTierId[],
  nowMs: number,
): number {
  const total = stats.probe_ok + stats.probe_fail;
  const probeReliability = total > 0 ? stats.probe_ok / total : 0.55;

  let recencyFactor = 1;
  if (stats.last_fail_at) {
    const failMs = Date.parse(stats.last_fail_at);
    if (!Number.isNaN(failMs)) {
      const ageSec = Math.max(0, (nowMs - failMs) / 1000);
      const halfLife = BACKBONE_STABILITY_FAIL_HALF_LIFE_SEC;
      recencyFactor = 1 - 0.35 * Math.exp((-ageSec * Math.LN2) / halfLife);
    }
  }

  const activePenalty = Math.min(0.35, stats.active_failures * 0.04);
  let latencyAdj = 0;
  if (stats.latency_ewma_ms != null && stats.latency_ewma_ms > 0) {
    latencyAdj = Math.max(0, Math.min(0.08, 0.08 * (1 - stats.latency_ewma_ms / 2500)));
  }

  const ladderTie = (1 - defaultLadderRank(tier, defaultLadder) / 20) * 0.002;
  return probeReliability * 0.55 + recencyFactor * 0.35 - activePenalty + latencyAdj + ladderTie;
}

export function rankDirectTiersByStability(
  configuredTiers: BackboneTierId[],
  statsByTier: Record<string, TierStabilityRecord>,
  defaultLadder: BackboneTierId[],
  nowMs: number,
): BackboneTierId[] {
  const direct = configuredTiers.filter((t) => !isCdnBackboneTier(t));
  return [...direct].sort((a, b) => {
    const sa = scoreTierStability(a, statsByTier[a] ?? emptyTierStabilityRecord(), defaultLadder, nowMs);
    const sb = scoreTierStability(b, statsByTier[b] ?? emptyTierStabilityRecord(), defaultLadder, nowMs);
    if (sb !== sa) return sb - sa;
    return defaultLadderRank(a, defaultLadder) - defaultLadderRank(b, defaultLadder);
  });
}

export function ensureCdnLastInOrder(tiers: BackboneTierId[]): BackboneTierId[] {
  const direct = tiers.filter((t) => !isCdnBackboneTier(t));
  const cdn = tiers.filter((t) => isCdnBackboneTier(t));
  return [...direct, ...cdn];
}

export function shouldStabilityPromoteActiveTier(opts: {
  active: BackboneTierId;
  challenger: BackboneTierId;
  statsByTier: Record<string, TierStabilityRecord>;
  defaultLadder: BackboneTierId[];
  lastStabilitySwitchAt: string | null | undefined;
  nowMs: number;
}): boolean {
  const activeStats = opts.statsByTier[opts.active] ?? emptyTierStabilityRecord();
  const challengerStats = opts.statsByTier[opts.challenger] ?? emptyTierStabilityRecord();
  const activeScore = scoreTierStability(opts.active, activeStats, opts.defaultLadder, opts.nowMs);
  const challengerScore = scoreTierStability(
    opts.challenger,
    challengerStats,
    opts.defaultLadder,
    opts.nowMs,
  );
  if (challengerScore <= activeScore * (1 + BACKBONE_STABILITY_SWITCH_MARGIN)) {
    return false;
  }
  if (opts.lastStabilitySwitchAt) {
    const switchedMs = Date.parse(opts.lastStabilitySwitchAt);
    if (
      !Number.isNaN(switchedMs) &&
      opts.nowMs - switchedMs < BACKBONE_STABILITY_SWITCH_COOLDOWN_SEC * 1000
    ) {
      return false;
    }
  }
  return true;
}

export function recoveryCandidatesAbove(
  dynamicRank: BackboneTierId[],
  active: BackboneTierId,
): BackboneTierId[] {
  const idx = dynamicRank.indexOf(active);
  if (idx <= 0) return [];
  return dynamicRank.slice(0, idx);
}

/** Tiers to try when leaving CDN or stepping to a higher stability rank after an outage. */
export function recoveryCandidatesForRankedSwitch(
  dynamicRank: BackboneTierId[],
  active: BackboneTierId,
): BackboneTierId[] {
  if (isCdnBackboneTier(active)) {
    return [...dynamicRank];
  }
  return recoveryCandidatesAbove(dynamicRank, active);
}

export function tierStabilitySummaries(
  dynamicRank: BackboneTierId[],
  statsByTier: Record<string, TierStabilityRecord>,
  defaultLadder: BackboneTierId[],
  nowMs: number,
): Array<{
  tier: string;
  rank: number;
  score: number;
  probe_ok: number;
  probe_fail: number;
  active_failures: number;
  latency_ewma_ms: number | null;
  last_fail_at: string | null;
}> {
  return dynamicRank.map((tier, rank) => {
    const stats = statsByTier[tier] ?? emptyTierStabilityRecord();
    return {
      tier,
      rank: rank + 1,
      score: Math.round(scoreTierStability(tier, stats, defaultLadder, nowMs) * 1000) / 1000,
      probe_ok: Math.round(stats.probe_ok * 10) / 10,
      probe_fail: Math.round(stats.probe_fail * 10) / 10,
      active_failures: Math.round(stats.active_failures * 10) / 10,
      latency_ewma_ms: stats.latency_ewma_ms,
      last_fail_at: stats.last_fail_at,
    };
  });
}