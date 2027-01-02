import {
  emptyTierStabilityRecord,
  rankDirectTiersByStability,
  recordActiveTierFailure,
  recoveryCandidatesForRankedSwitch,
  type TierStabilityRecord,
} from "./backboneStability";
import type { BackboneTierId } from "./tiers";
import { isCdnBackboneTier, probeableBackboneTiers } from "./tiers";
import {
  WATCHDOG_ACTIVE_INTERVAL_SEC,
  WATCHDOG_CDN_RECOVERY_INTERVAL_SEC,
  WATCHDOG_FAIL_LIMIT,
  WATCHDOG_PROBE_TIMEOUT_SEC,
  WATCHDOG_RECOVERY_INTERVAL_SEC,
  WATCHDOG_RETRY_DELAY_SEC,
  WATCHDOG_TIER5_GRACE_SEC,
} from "./constants";

export const BACKBONE_WATCHDOG_DEFAULTS = {
  activeIntervalSec: WATCHDOG_ACTIVE_INTERVAL_SEC,
  failLimit: WATCHDOG_FAIL_LIMIT,
  recoveryIntervalSec: WATCHDOG_RECOVERY_INTERVAL_SEC,
  cdnRecoveryIntervalSec: WATCHDOG_CDN_RECOVERY_INTERVAL_SEC,
  probeTimeoutSec: WATCHDOG_PROBE_TIMEOUT_SEC,
  retryDelaySec: WATCHDOG_RETRY_DELAY_SEC,
  tier5GraceSec: WATCHDOG_TIER5_GRACE_SEC,
} as const;

export type BackboneWatchdogState = {
  active: BackboneTierId;
  consecutiveActiveFailures: number;
  ticksSinceRecoveryCheck: number;
  tierStats?: Partial<Record<BackboneTierId, TierStabilityRecord>>;
  dynamicRank?: BackboneTierId[];
  lastStabilitySwitchAt?: string | null;
  /** Epoch ms — while active is tier5-reverse, probe failures do not count toward failover. */
  tier5FailoverGraceUntilMs?: number;
};

export type BackboneWatchdogStep = {
  state: BackboneWatchdogState;
  switchedTo: BackboneTierId | null;
  /** One-shot ordered probe across probeable tiers (for logging / tests). */
  probedTiers: BackboneTierId[];
  blindCdnSwitch: boolean;
  /** Active probe failed but tier5 grace suppressed failure accounting. */
  tier5GraceSuppressedFailure?: boolean;
};

export function bumpTier5FailoverGraceUntilMs(
  nowMs: number,
  graceSec: number = BACKBONE_WATCHDOG_DEFAULTS.tier5GraceSec,
): number {
  return nowMs + graceSec * 1000;
}

export function initBackboneWatchdogState(
  ladder: BackboneTierId[],
  probe: (tier: BackboneTierId) => boolean,
): BackboneWatchdogState {
  const probeable = probeableBackboneTiers(ladder);
  let active: BackboneTierId = probeable[0] ?? "tier1-reality";
  for (const t of probeable) {
    if (probe(t)) {
      active = t;
      break;
    }
  }
  return { active, consecutiveActiveFailures: 0, ticksSinceRecoveryCheck: 0 };
}

/**
 * Given probe results for all candidates (in arbitrary completion order), pick the
 * highest-priority healthy tier per ladder order.
 */
export function pickParallelProbeWinner(
  ladder: BackboneTierId[],
  candidates: BackboneTierId[],
  probeOk: (tier: BackboneTierId) => boolean,
): BackboneTierId | null {
  const want = new Set(candidates);
  for (const tier of ladder) {
    if (!want.has(tier) || isCdnBackboneTier(tier)) continue;
    if (probeOk(tier)) return tier;
  }
  return null;
}

/** First parallel responder with HTTP 200/204 — ignores ladder rank (emergency failover). */
export function pickFirstResponderProbeWinner(
  completionOrder: BackboneTierId[],
  probeOk: (tier: BackboneTierId) => boolean,
): BackboneTierId | null {
  for (const tier of completionOrder) {
    if (isCdnBackboneTier(tier)) continue;
    if (probeOk(tier)) return tier;
  }
  return null;
}

export type ProbeParallelMode = "priority" | "first_responder";

export function probeCandidatesParallel(
  ladder: BackboneTierId[],
  candidates: BackboneTierId[],
  probe: (tier: BackboneTierId) => boolean,
  opts?: { mode?: ProbeParallelMode; completionOrder?: BackboneTierId[] },
): { winner: BackboneTierId | null; probedTiers: BackboneTierId[] } {
  const probedTiers = [...candidates].filter((t) => !isCdnBackboneTier(t));
  const mode = opts?.mode ?? "priority";
  let winner: BackboneTierId | null = null;
  if (mode === "first_responder") {
    const order = opts?.completionOrder ?? probedTiers;
    winner = pickFirstResponderProbeWinner(order, probe);
  } else {
    winner = pickParallelProbeWinner(ladder, candidates, probe);
  }
  return { winner, probedTiers };
}

function statsMap(state: BackboneWatchdogState, ladder: BackboneTierId[]): Record<string, TierStabilityRecord> {
  const out: Record<string, TierStabilityRecord> = {};
  for (const tier of probeableBackboneTiers(ladder)) {
    out[tier] = { ...emptyTierStabilityRecord(), ...state.tierStats?.[tier] };
  }
  return out;
}

export function backboneWatchdogStep(
  ladder: BackboneTierId[],
  state: BackboneWatchdogState,
  probe: (tier: BackboneTierId) => boolean,
  opts?: { tickSec?: number; nowMs?: number },
): BackboneWatchdogStep {
  const tickSec = opts?.tickSec ?? BACKBONE_WATCHDOG_DEFAULTS.activeIntervalSec;
  const nowMs = opts?.nowMs ?? Date.now();
  let {
    active,
    consecutiveActiveFailures,
    ticksSinceRecoveryCheck,
    tierStats = {},
    dynamicRank,
    lastStabilitySwitchAt,
  } = state;
  let switchedTo: BackboneTierId | null = null;
  let blindCdnSwitch = false;
  let probedTiers: BackboneTierId[] = [];
  let tier5GraceSuppressedFailure = false;
  let tier5FailoverGraceUntilMs = state.tier5FailoverGraceUntilMs;
  const statsByTier = statsMap({ ...state, tierStats }, ladder);
  const rank =
    dynamicRank ?? rankDirectTiersByStability(ladder, statsByTier, ladder, nowMs);

  const cdnConfigured = ladder.includes("tier6-cdn");
  const probeable = probeableBackboneTiers(ladder);

  if (isCdnBackboneTier(active)) {
    ticksSinceRecoveryCheck += tickSec;
    if (ticksSinceRecoveryCheck >= BACKBONE_WATCHDOG_DEFAULTS.cdnRecoveryIntervalSec) {
      ticksSinceRecoveryCheck = 0;
      const cdnRank =
        dynamicRank ?? rankDirectTiersByStability(ladder, statsByTier, ladder, nowMs);
      const candidates = recoveryCandidatesForRankedSwitch(cdnRank, active);
      const parallel = probeCandidatesParallel(ladder, candidates, probe, { mode: "priority" });
      probedTiers = parallel.probedTiers;
      if (parallel.winner) {
        active = parallel.winner;
        switchedTo = parallel.winner;
      }
    }
    const updatedStats = statsMap({ tierStats }, ladder);
    const updatedRank = rankDirectTiersByStability(ladder, updatedStats, ladder, nowMs);
    return {
      state: {
        active,
        consecutiveActiveFailures: 0,
        ticksSinceRecoveryCheck,
        tierStats,
        dynamicRank: updatedRank,
        lastStabilitySwitchAt,
        tier5FailoverGraceUntilMs,
      },
      switchedTo,
      probedTiers,
      blindCdnSwitch: false,
    };
  }

  const activeHealthy = probe(active);
  if (activeHealthy) {
    consecutiveActiveFailures = 0;
    ticksSinceRecoveryCheck += tickSec;
  } else if (
    active === "tier5-reverse" &&
    tier5FailoverGraceUntilMs != null &&
    nowMs < tier5FailoverGraceUntilMs
  ) {
    tier5GraceSuppressedFailure = true;
  } else {
    consecutiveActiveFailures += 1;
    ticksSinceRecoveryCheck = 0;
    if (!isCdnBackboneTier(active)) {
      tierStats = {
        ...tierStats,
        [active]: recordActiveTierFailure(statsByTier[active] ?? emptyTierStabilityRecord(), new Date(nowMs).toISOString()),
      };
    }
    if (consecutiveActiveFailures >= BACKBONE_WATCHDOG_DEFAULTS.failLimit) {
      consecutiveActiveFailures = 0;
      const failoverRank = rankDirectTiersByStability(
        ladder,
        statsMap({ tierStats }, ladder),
        ladder,
        nowMs,
      );
      const candidates = failoverRank.filter((t) => t !== active);
      for (const t of probeable) {
        if (t !== active && !candidates.includes(t)) candidates.push(t);
      }
      const parallel = probeCandidatesParallel(ladder, candidates, probe, { mode: "first_responder" });
      probedTiers = parallel.probedTiers;
      if (parallel.winner && parallel.winner !== active) {
        switchedTo = parallel.winner;
        active = parallel.winner;
      } else if (!parallel.winner && cdnConfigured) {
        active = "tier6-cdn";
        switchedTo = "tier6-cdn";
        blindCdnSwitch = true;
      }
    }
  }

  const updatedStats = statsMap({ tierStats }, ladder);
  const updatedRank = rankDirectTiersByStability(ladder, updatedStats, ladder, nowMs);

  return {
    state: {
      active,
      consecutiveActiveFailures,
      ticksSinceRecoveryCheck,
      tierStats,
      dynamicRank: updatedRank,
      lastStabilitySwitchAt,
      tier5FailoverGraceUntilMs,
    },
    switchedTo,
    probedTiers,
    blindCdnSwitch,
    tier5GraceSuppressedFailure,
  };
}

export function renderBackboneWatchdogShell(opts: {
  etcDir?: string;
  ladderPath?: string;
  activeTierPath?: string;
  apiPort?: number;
  probePort?: number;
}): string {
  const D = opts.etcDir ?? "/etc/vpn-relay";
  const LADDER = opts.ladderPath ?? `${D}/backbone-ladder.json`;
  const ACTIVE = opts.activeTierPath ?? `${D}/backbone.active-tier`;
  const API = opts.apiPort ?? 10085;
  const PROBE = opts.probePort ?? 18081;
  const { activeIntervalSec, failLimit, recoveryIntervalSec } = BACKBONE_WATCHDOG_DEFAULTS;
  return `#!/bin/bash
# vpn-backbone-watchdog: passive tier failover (generated by vpn-manager)
set -euo pipefail
D=${D}
LADDER=${LADDER}
ACTIVE=${ACTIVE}
API_PORT=${API}
PROBE_PORT=${PROBE}
INTERVAL=${activeIntervalSec}
FAIL_LIMIT=${failLimit}
RECOVERY_EVERY=${recoveryIntervalSec}
CDN_TIER=tier6-cdn
RULE_TAG=active-backbone

read_ladder() {
  python3 - "$LADDER" <<'PY'
import json, sys
raw = json.load(open(sys.argv[1]))
for t in raw.get("tiers", []):
  print(t)
PY
}

tier_rank() {
  local want="$1" t r=0
  while IFS= read -r t; do
    [ "$t" = "$want" ] && echo "$r" && return 0
    r=$((r+1))
  done < <(read_ladder)
  echo "9999"
}

is_cdn_tier() { [ "$1" = "$CDN_TIER" ]; }

probe_tier() {
  local tier="$1"
  is_cdn_tier "$tier" && return 1
  case "$tier" in
    tier1-reality|tier2-xhttp-tls|tier3-hy2|tier4-tuic|tier5-reverse)
      curl -fsS --max-time 4 "http://127.0.0.1:\${PROBE_PORT}/" -o /dev/null -w '%{http_code}' | grep -qE '^204$'
      ;;
    *) return 1 ;;
  esac
}

hot_swap() {
  local tier="$1"
  echo "$tier" > "$ACTIVE"
  curl -fsS -X POST "http://127.0.0.1:\${API_PORT}/RoutingService/RemoveRuleByTag" \\
    -H 'Content-Type: application/json' -d "{\\"ruleTag\\":\\"\${RULE_TAG}\\"}" >/dev/null || true
  curl -fsS -X POST "http://127.0.0.1:\${API_PORT}/RoutingService/AddRules" \\
    -H 'Content-Type: application/json' \\
    -d "{\\"rules\\":[{\\"type\\":\\"field\\",\\"inboundTag\\":[\\"fwd-subs\\"],\\"outboundTag\\":\\"\${tier}\\",\\"ruleTag\\":\\"\${RULE_TAG}\\"}]}" >/dev/null
  curl -fsS -X POST "http://127.0.0.1:\${API_PORT}/RoutingService/ApplyRules" >/dev/null
  logger -t vpn-backbone-watchdog "switched active backbone to $tier"
}

active_tier=$(cat "$ACTIVE" 2>/dev/null || echo tier1-reality)
hot_swap "$active_tier" || true

bad=0
recovery_in=0
while true; do
  active_tier=$(cat "$ACTIVE" 2>/dev/null || echo tier1-reality)
  if is_cdn_tier "$active_tier"; then
  sleep "$INTERVAL"
  continue
  fi
  if probe_tier "$active_tier"; then
    bad=0
    recovery_in=$((recovery_in + INTERVAL))
    if [ "$recovery_in" -ge "$RECOVERY_EVERY" ]; then
      recovery_in=0
      while IFS= read -r t; do
        is_cdn_tier "$t" && continue
        [ "$(tier_rank "$t")" -lt "$(tier_rank "$active_tier")" ] || break
        if probe_tier "$t"; then
          hot_swap "$t"
          break
        fi
      done < <(read_ladder)
    fi
  else
    bad=$((bad+1))
    recovery_in=0
    if [ "$bad" -ge "$FAIL_LIMIT" ]; then
      bad=0
      switched=""
      while IFS= read -r t; do
        is_cdn_tier "$t" && continue
        if probe_tier "$t"; then switched="$t"; break; fi
      done < <(read_ladder)
      if [ -n "$switched" ]; then
        hot_swap "$switched"
      elif read_ladder | grep -qx "$CDN_TIER"; then
        hot_swap "$CDN_TIER"
      fi
    fi
  fi
  sleep "$INTERVAL"
done
`;
}