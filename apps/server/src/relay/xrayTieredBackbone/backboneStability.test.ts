import { describe, expect, test } from "bun:test";
import type { BackboneTierId } from "./tiers";
import {
  emptyTierStabilityRecord,
  normalizeTierStats,
  rankDirectTiersByStability,
  recordActiveTierFailure,
  recordTierProbe,
  recoveryCandidatesForRankedSwitch,
} from "./backboneStability";
import {
  BACKBONE_WATCHDOG_DEFAULTS,
  backboneWatchdogStep,
  bumpTier5FailoverGraceUntilMs,
  probeCandidatesParallel,
  pickFirstResponderProbeWinner,
} from "./backboneWatchdog";

const LADDER: BackboneTierId[] = [
  "tier5-reverse",
  "tier3-hy2",
  "tier2-xhttp-tls",
  "tier1-reality",
  "tier4-tuic",
  "tier6-cdn",
];

const betterTier2Stats = normalizeTierStats(
  {
    "tier5-reverse": {
      ...emptyTierStabilityRecord(),
      probe_ok: 20,
      probe_fail: 15,
      active_failures: 6,
      last_fail_at: "2030-06-01T11:50:00Z",
    },
    "tier2-xhttp-tls": {
      ...emptyTierStabilityRecord(),
      probe_ok: 120,
      probe_fail: 1,
      latency_ewma_ms: 80,
    },
  },
  LADDER.filter((t) => t !== "tier6-cdn"),
);

describe("backboneStability scoring", () => {
  test("ranks more reliable tier above unstable default-primary", () => {
    const now = Date.parse("2030-06-01T12:00:00Z");
    const rank = rankDirectTiersByStability(LADDER, betterTier2Stats, LADDER, now);
    expect(rank[0]).toBe("tier2-xhttp-tls");
    expect(rank).not.toContain("tier6-cdn");
  });

  test("normalizeTierStats is backward compatible when stats missing", () => {
    const stats = normalizeTierStats(undefined, ["tier5-reverse", "tier2-xhttp-tls"]);
    expect(stats["tier5-reverse"]?.probe_ok).toBe(0);
    expect(stats["tier2-xhttp-tls"]?.probe_fail).toBe(0);
  });

  test("recordActiveTierFailure and probes accumulate decayed counters", () => {
    let st = recordTierProbe(emptyTierStabilityRecord(), true, 100, "2030-06-01T10:00:00Z");
    st = recordTierProbe(st, false, null, "2030-06-01T10:01:00Z");
    st = recordActiveTierFailure(st, "2030-06-01T10:02:00Z");
    expect(st.probe_ok).toBeGreaterThan(0);
    expect(st.probe_fail).toBeGreaterThan(0);
    expect(st.active_failures).toBe(1);
  });

  test("tier6-cdn never appears in stability rank", () => {
    const rank = rankDirectTiersByStability(
      LADDER,
      normalizeTierStats({}, LADDER.filter((t) => t !== "tier6-cdn")),
      LADDER,
      Date.now(),
    );
    expect(rank).not.toContain("tier6-cdn");
  });

  test("recoveryCandidatesForRankedSwitch returns full direct rank when on CDN", () => {
    const rank = ["tier2-xhttp-tls", "tier5-reverse"] as BackboneTierId[];
    expect(recoveryCandidatesForRankedSwitch(rank, "tier6-cdn")).toEqual(rank);
  });

  test("first_responder failover still independent of stability rank order", () => {
    const completion = ["tier4-tuic", "tier2-xhttp-tls"] as BackboneTierId[];
    const winner = pickFirstResponderProbeWinner(completion, (t) => t === "tier2-xhttp-tls");
    expect(winner).toBe("tier2-xhttp-tls");
    const priority = probeCandidatesParallel(LADDER, ["tier2-xhttp-tls", "tier3-hy2"], (t) =>
      ["tier2-xhttp-tls", "tier3-hy2"].includes(t),
    );
    expect(priority.winner).toBe("tier3-hy2");
  });
});

describe("backboneWatchdog stability switching policy", () => {
  const nowMs = Date.parse("2030-06-01T12:00:00Z");

  test("never preempts a healthy direct tier for a higher-ranked direct tier", () => {
    const dynamicRank = rankDirectTiersByStability(LADDER, betterTier2Stats, LADDER, nowMs);
    expect(dynamicRank[0]).toBe("tier2-xhttp-tls");
    const st = {
      active: "tier5-reverse" as const,
      consecutiveActiveFailures: 0,
      ticksSinceRecoveryCheck: BACKBONE_WATCHDOG_DEFAULTS.recoveryIntervalSec + 10,
      tierStats: betterTier2Stats,
      dynamicRank,
    };
    const step = backboneWatchdogStep(
      LADDER,
      st,
      (t) => t === "tier5-reverse" || t === "tier2-xhttp-tls",
      { nowMs, tickSec: 150 },
    );
    expect(step.switchedTo).toBeNull();
    expect(step.state.active).toBe("tier5-reverse");
  });

  test("tier5-reverse probe failures during grace do not count toward failover", () => {
    const nowMs = Date.parse("2030-06-15T10:00:00Z");
    const st = {
      active: "tier5-reverse" as const,
      consecutiveActiveFailures: 1,
      ticksSinceRecoveryCheck: 0,
      tierStats: betterTier2Stats,
      dynamicRank: rankDirectTiersByStability(LADDER, betterTier2Stats, LADDER, nowMs),
      tier5FailoverGraceUntilMs: bumpTier5FailoverGraceUntilMs(nowMs),
    };
    const step = backboneWatchdogStep(LADDER, st, () => false, { nowMs });
    expect(step.tier5GraceSuppressedFailure).toBe(true);
    expect(step.state.consecutiveActiveFailures).toBe(1);
    expect(step.switchedTo).toBeNull();
  });

  test("failover after active outage uses probe path (not rank promotion while healthy)", () => {
    const st = {
      active: "tier5-reverse" as const,
      consecutiveActiveFailures: 1,
      ticksSinceRecoveryCheck: 0,
      tierStats: betterTier2Stats,
      dynamicRank: rankDirectTiersByStability(LADDER, betterTier2Stats, LADDER, nowMs),
    };
    const step = backboneWatchdogStep(LADDER, st, (t) => t === "tier2-xhttp-tls", { nowMs });
    expect(step.switchedTo).toBe("tier2-xhttp-tls");
  });

  test("recovering from tier6-cdn picks highest-ranked healthy direct tier", () => {
    const dynamicRank = rankDirectTiersByStability(LADDER, betterTier2Stats, LADDER, nowMs);
    const st = {
      active: "tier6-cdn" as const,
      consecutiveActiveFailures: 0,
      ticksSinceRecoveryCheck: BACKBONE_WATCHDOG_DEFAULTS.cdnRecoveryIntervalSec,
      tierStats: betterTier2Stats,
      dynamicRank,
    };
    const step = backboneWatchdogStep(
      LADDER,
      st,
      (t) => t === "tier2-xhttp-tls",
      { nowMs, tickSec: 150 },
    );
    expect(step.switchedTo).toBe("tier2-xhttp-tls");
    expect(step.state.active).toBe("tier2-xhttp-tls");
  });
});