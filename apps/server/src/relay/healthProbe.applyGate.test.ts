import { describe, expect, test } from "bun:test";
import { buildRelayApplyHealthGateScript } from "./healthProbe";

describe("buildRelayApplyHealthGateScript", () => {
  test("entry gate requires relay and fast bits", () => {
    const s = buildRelayApplyHealthGateScript("entry");
    expect(s).toContain("entry_relay:1");
    expect(s).toContain("entry_fast:1");
    expect(s).toContain("exit 1");
  });

  test("legacy exit gate checks backbone-specific probe", () => {
    const s = buildRelayApplyHealthGateScript("exit", {
      entryIpv4: "10.0.0.1",
      controlPort: 24680,
    });
    expect(s).toContain("V6_OK=1");
    expect(s).toContain("V4_OK=1");
    expect(s).toContain("BACKBONE=");
  });

  test("tiered exit gate omits rathole stack probe requirements", () => {
    const s = buildRelayApplyHealthGateScript("exit", {
      entryIpv4: "10.0.0.1",
      controlPort: 24680,
      xrayTieredBackbone: true,
    });
    expect(s).not.toContain("missing BACKBONE");
    expect(s).not.toContain("v6 backbone probe failed");
    expect(s).toContain("tiered=1");
    expect(s).not.toContain("exit fast unhealthy");
  });
});