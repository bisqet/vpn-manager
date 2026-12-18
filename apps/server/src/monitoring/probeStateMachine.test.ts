import { describe, expect, test } from "bun:test";
import { advanceProbeState, createProbeStateMachine } from "./probeStateMachine";

describe("probeStateMachine", () => {
  test("alerts down after threshold consecutive failures", () => {
    let sm = createProbeStateMachine();
    const base = { alertThreshold: 2, cooldownMs: 60_000 };
    const t1 = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:00:00.000Z" });
    expect(t1.shouldAlertDown).toBe(false);
    sm = t1.state;
    const t2 = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:00:15.000Z" });
    expect(t2.shouldAlertDown).toBe(true);
    expect(t2.state.dropCount).toBe(1);
  });

  test("recovery reports outage duration", () => {
    let sm = createProbeStateMachine();
    const base = { alertThreshold: 1, cooldownMs: 0 };
    const down = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:00:00.000Z" });
    sm = down.state;
    const up = advanceProbeState(sm, { ...base, ok: true, at: "2026-01-01T00:05:00.000Z" });
    expect(up.shouldAlertRecovery).toBe(true);
    expect(up.outageDurationMs).toBe(5 * 60 * 1000);
  });

  test("cooldown suppresses repeat down alerts", () => {
    let sm = createProbeStateMachine();
    const base = { alertThreshold: 1, cooldownMs: 300_000 };
    sm = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:00:00.000Z" }).state;
    sm = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:01:00.000Z" }).state;
    const again = advanceProbeState(sm, { ...base, ok: false, at: "2026-01-01T00:02:00.000Z" });
    expect(again.shouldAlertDown).toBe(false);
  });
});