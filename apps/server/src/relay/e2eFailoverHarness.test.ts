import { describe, expect, test } from "bun:test";
import { BACKBONE_WATCH_DEFAULTS, backboneWatchStep, initBackboneWatchState } from "./backboneWatch";

/**
 * Executable harness for backbone failover rules (ARCHITECTURE §4.3).
 * Docker e2e covers live probes; this proves state machine under blackhole scenarios.
 */
describe("e2e failover harness (simulated probes)", () => {
  test("v6 blackhole -> switch to v4 after failLimit when v4 healthy", () => {
    let v6Down = false;
    const probe = (s: "v4" | "v6") => (s === "v6" ? !v6Down : true);
    let st = initBackboneWatchState(probe);
    expect(st.active).toBe("v6");
    v6Down = true;
    for (let i = 0; i < BACKBONE_WATCH_DEFAULTS.failLimit - 1; i++) {
      st = backboneWatchStep(st, probe).state;
    }
    const final = backboneWatchStep(st, probe);
    expect(final.switchedTo).toBe("v4");
    expect(final.state.active).toBe("v4");
  });

  test("both paths down: never switches away from current", () => {
    const probe = () => false;
    let st = initBackboneWatchState(probe);
    const start = st.active;
    for (let i = 0; i < 20; i++) {
      st = backboneWatchStep(st, probe).state;
    }
    expect(st.active).toBe(start);
  });

  test("fail-back to v6 after backLimit on v4", () => {
    let v6Up = false;
    const probe = (s: "v4" | "v6") => (s === "v4" ? true : v6Up);
    let st: ReturnType<typeof initBackboneWatchState> = { active: "v4", consecutiveBad: 0, consecutiveGoodV6: 0 };
    v6Up = true;
    let switched: string | null = null;
    for (let i = 0; i < BACKBONE_WATCH_DEFAULTS.backLimit; i++) {
      const step = backboneWatchStep(st, probe);
      st = step.state;
      if (step.switchedTo) switched = step.switchedTo;
    }
    expect(switched).toBe("v6");
  });
});