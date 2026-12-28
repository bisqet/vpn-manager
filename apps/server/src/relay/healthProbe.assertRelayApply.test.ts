import { describe, expect, test } from "bun:test";
import { assertRelayApplyHealthOrThrow } from "./healthProbe";
import type { RelayHealthSnapshot } from "./types";

function snapshot(partial: Partial<RelayHealthSnapshot> & Pick<RelayHealthSnapshot, "detail">): RelayHealthSnapshot {
  return {
    backboneActive: "v4",
    backboneV4Healthy: false,
    backboneV6Healthy: false,
    lastCheckedAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

describe("assertRelayApplyHealthOrThrow", () => {
  test("tiered detail passes with legacy control-port probes at zero", () => {
    const health = snapshot({
      detail:
        "entry_relay:1 entry_fast:1; relay:1 fast:1 probes:v6=0,v4=0 tiered=1",
    });
    expect(() => assertRelayApplyHealthOrThrow(health)).not.toThrow();
  });

  test("legacy v4 backbone still fails when active stack probes are unhealthy", () => {
    const health = snapshot({
      detail: "entry_relay:1 entry_fast:1; relay:1 fast:1 probes:v6=0,v4=0 tiered=0",
      backboneV4Healthy: false,
    });
    expect(() => assertRelayApplyHealthOrThrow(health)).toThrow("Post-apply health probe");
  });

  test("xrayTieredBackbone option skips legacy backbone probe enforcement", () => {
    const health = snapshot({
      detail: "entry_relay:1 entry_fast:1; relay:1 fast:1 probes:v6=1,v4=0 tiered=0",
      backboneV4Healthy: false,
    });
    expect(() => assertRelayApplyHealthOrThrow(health, { xrayTieredBackbone: true })).not.toThrow();
  });
});