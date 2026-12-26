import { describe, expect, test } from "bun:test";
import {
  AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT,
  emptyAutoRegimeState,
  maybePassiveUnlatch,
  recordFreeProbeWhileLatched,
  requiredCleanProbeHours,
} from "./autoRegime";

describe("auto regime unlatch", () => {
  test("1h DPI outage does not unlatch without full streak", () => {
    const base = emptyAutoRegimeState();
    base.regime = "CENSORED_LATCHED";
    const t0 = 1_000_000;
    let st = recordFreeProbeWhileLatched(base, true, t0, AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT);
    const { unlatched } = maybePassiveUnlatch(st, t0 + 3600);
    expect(unlatched).toBe(false);
  });

  test("24h continuous clean probes unlatch passively", () => {
    const base = emptyAutoRegimeState();
    base.regime = "CENSORED_LATCHED";
    const hours = requiredCleanProbeHours(0);
    const probesNeeded = Math.ceil((hours * 3600) / AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT);
    let st = base;
    let now = 0;
    for (let i = 0; i < probesNeeded; i++) {
      now += AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT;
      st = recordFreeProbeWhileLatched(st, true, now, AUTO_FREE_PROBE_INTERVAL_SEC_DEFAULT);
    }
    const { state, unlatched } = maybePassiveUnlatch(st, now);
    expect(unlatched).toBe(true);
    expect(state.regime).toBe("FREE_PREFERRED");
  });

  test("escalating backoff levels", () => {
    expect(requiredCleanProbeHours(0)).toBe(24);
    expect(requiredCleanProbeHours(1)).toBe(72);
    expect(requiredCleanProbeHours(3)).toBe(14 * 24);
  });
});