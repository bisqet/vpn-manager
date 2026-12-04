import { describe, expect, test } from "bun:test";
import {
  BACKBONE_WATCH_DEFAULTS,
  backboneWatchStep,
  initBackboneWatchState,
  renderBackboneWatchShell,
} from "./backboneWatch";

describe("backboneWatch state machine", () => {
  test("prefers v6 when both healthy at init", () => {
    const st = initBackboneWatchState(() => true);
    expect(st.active).toBe("v6");
  });

  test("falls back to v4 when v6 down at init", () => {
    const st = initBackboneWatchState((s) => s === "v4");
    expect(st.active).toBe("v4");
  });

  test("does not switch when current and alternate both down", () => {
    let st = initBackboneWatchState(() => true);
    const probe = (stack: "v4" | "v6") => stack === "v6";
    st = { active: "v6", consecutiveBad: 0, consecutiveGoodV6: 0 };
    for (let i = 0; i < BACKBONE_WATCH_DEFAULTS.failLimit; i++) {
      const step = backboneWatchStep(st, () => false);
      st = step.state;
    }
    expect(st.active).toBe("v6");
    expect(st.consecutiveBad).toBe(BACKBONE_WATCH_DEFAULTS.failLimit);
  });

  test("switches after failLimit when alternate healthy", () => {
    let st: ReturnType<typeof initBackboneWatchState> = {
      active: "v6",
      consecutiveBad: 0,
      consecutiveGoodV6: 0,
    };
    const probe = (stack: "v4" | "v6") => stack === "v4";
    let switched: string | null = null;
    for (let i = 0; i < BACKBONE_WATCH_DEFAULTS.failLimit; i++) {
      const step = backboneWatchStep(st, probe);
      st = step.state;
      if (step.switchedTo) switched = step.switchedTo;
    }
    expect(switched).toBe("v4");
    expect(st.active).toBe("v4");
  });

  test("returns to v6 after backLimit healthy v6 probes while on v4", () => {
    let st = { active: "v4" as const, consecutiveBad: 0, consecutiveGoodV6: 0 };
    const probe = (stack: "v4" | "v6") => stack === "v4" || stack === "v6";
    let switched: string | null = null;
    for (let i = 0; i < BACKBONE_WATCH_DEFAULTS.backLimit; i++) {
      const step = backboneWatchStep(st, probe);
      st = step.state;
      if (step.switchedTo) switched = step.switchedTo;
    }
    expect(switched).toBe("v6");
  });
});

describe("renderBackboneWatchShell", () => {
  test("embeds probe thresholds from ARCHITECTURE", () => {
    const sh = renderBackboneWatchShell({ entryIpv4: "203.0.113.1", controlPort: 24680 });
    expect(sh).toContain("FAIL_LIMIT=2");
    expect(sh).toContain("BACK_LIMIT=10");
    expect(sh).toContain("INTERVAL=3");
    expect(sh).toContain("[ $ok -ge 2 ]");
  });
});