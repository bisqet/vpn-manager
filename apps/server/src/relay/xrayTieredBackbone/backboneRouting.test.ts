import { describe, expect, test } from "bun:test";
import { resolvePersistedHealthyActiveTier } from "./backboneRouting";

describe("resolvePersistedHealthyActiveTier", () => {
  const ladder = ["tier5-reverse", "tier4-tuic", "tier3-hy2"] as const;

  test("keeps tier when file matches state and no consecutive failures", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic\n",
        stateJson: JSON.stringify({
          active_tier: "tier4-tuic",
          consecutive_active_failures: 0,
          tier_stats: { "tier4-tuic": { active_failures: 0.51, probe_ok: 1 } },
        }),
      }),
    ).toBe("tier4-tuic");
  });

  test("keeps tier when decayed tier_stats.active_failures > 0 but consecutive failures are zero", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: JSON.stringify({
          active_tier: "tier4-tuic",
          consecutive_active_failures: 0,
          tier_stats: { "tier4-tuic": { active_failures: 0.25 } },
        }),
      }),
    ).toBe("tier4-tuic");
  });

  test("falls back when consecutive_active_failures > 0", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: JSON.stringify({
          active_tier: "tier4-tuic",
          consecutive_active_failures: 1,
        }),
      }),
    ).toBeNull();
  });

  test("falls back when state.active_tier mismatches file", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: JSON.stringify({
          active_tier: "tier5-reverse",
          consecutive_active_failures: 0,
        }),
      }),
    ).toBeNull();
  });

  test("falls back when state json missing or unparseable", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: null,
      }),
    ).toBeNull();
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: "{not-json",
      }),
    ).toBeNull();
  });

  test("falls back on open outage", () => {
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: JSON.stringify({
          active_tier: "tier4-tuic",
          consecutive_active_failures: 0,
          open_outage_started_at: "2026-01-01T00:00:00Z",
        }),
      }),
    ).toBeNull();
  });
});