import { describe, expect, test } from "bun:test";
import type { BackboneTierId } from "./tiers";
import {
  emptyTierStabilityRecord,
  normalizeTierStats,
  rankDirectTiersByStability,
  recordActiveTierFailure,
  recordTierProbe,
  shouldStabilityPromoteActiveTier,
} from "./backboneStability";
import { BACKBONE_STABILITY_SWITCH_COOLDOWN_SEC } from "./constants";
import { probeCandidatesParallel, pickFirstResponderProbeWinner } from "./backboneWatchdog";

const LADDER: BackboneTierId[] = [
  "tier5-reverse",
  "tier3-hy2",
  "tier2-xhttp-tls",
  "tier1-reality",
  "tier4-tuic",
  "tier6-cdn",
];

describe("backboneStability scoring", () => {
  test("ranks more reliable tier above unstable default-primary", () => {
    const now = Date.parse("2030-06-01T12:00:00Z");
    const stats = normalizeTierStats(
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
          probe_ok: 80,
          probe_fail: 2,
          latency_ewma_ms: 120,
        },
      },
      LADDER.filter((t) => t !== "tier6-cdn"),
    );
    const rank = rankDirectTiersByStability(LADDER, stats, LADDER, now);
    expect(rank[0]).toBe("tier2-xhttp-tls");
    expect(rank).not.toContain("tier6-cdn");
  });

  test("hysteresis blocks small score gaps and cooldown", () => {
    const now = Date.parse("2030-06-01T12:00:00Z");
    const stats = normalizeTierStats(
      {
        "tier5-reverse": { ...emptyTierStabilityRecord(), probe_ok: 50, probe_fail: 5 },
        "tier2-xhttp-tls": { ...emptyTierStabilityRecord(), probe_ok: 52, probe_fail: 4 },
      },
      LADDER.filter((t) => t !== "tier6-cdn"),
    );
    expect(
      shouldStabilityPromoteActiveTier({
        active: "tier5-reverse",
        challenger: "tier2-xhttp-tls",
        statsByTier: stats,
        defaultLadder: LADDER,
        lastStabilitySwitchAt: "2030-06-01T11:55:00Z",
        nowMs: now,
      }),
    ).toBe(false);
    const betterChallenger = {
      ...stats,
      "tier2-xhttp-tls": {
        ...stats["tier2-xhttp-tls"]!,
        probe_ok: 120,
        probe_fail: 1,
        latency_ewma_ms: 80,
      },
    };
    expect(
      shouldStabilityPromoteActiveTier({
        active: "tier5-reverse",
        challenger: "tier2-xhttp-tls",
        statsByTier: betterChallenger,
        defaultLadder: LADDER,
        lastStabilitySwitchAt: new Date(
          now - (BACKBONE_STABILITY_SWITCH_COOLDOWN_SEC + 10) * 1000,
        ).toISOString(),
        nowMs: now,
      }),
    ).toBe(true);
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