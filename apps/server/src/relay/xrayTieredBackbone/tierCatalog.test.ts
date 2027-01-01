import { describe, expect, test } from "bun:test";
import { backbonePurposesForMode, tiersForEffectiveMode } from "./tierCatalog";

describe("tiersForEffectiveMode", () => {
  test("free mode has 5 free tiers only", () => {
    const tiers = tiersForEffectiveMode("free", { tier2Enabled: true, cdnEnabled: true });
    expect(tiers).toHaveLength(5);
    expect(tiers.every((t) => t.startsWith("free"))).toBe(true);
    expect(tiers).not.toContain("tier1-reality");
  });

  test("censored mode matches legacy ladder pieces", () => {
    const tiers = tiersForEffectiveMode("censored", { tier2Enabled: false, cdnEnabled: false });
    expect(tiers).toContain("tier1-reality");
    expect(tiers).not.toContain("free1-ss2022");
  });

  test("auto mode union includes free and censored families", () => {
    const tiers = tiersForEffectiveMode("auto", { tier2Enabled: true, cdnEnabled: true });
    expect(tiers).toContain("free1-ss2022");
    expect(tiers).toContain("tier1-reality");
    expect(tiers).toContain("tier6-cdn");
    expect(tiers.filter((t) => t.includes("hy2"))).toHaveLength(1);
    expect(tiers.filter((t) => t.includes("tuic"))).toHaveLength(1);
  });
});

describe("backbonePurposesForMode", () => {
  test("free mode allocates free and censored backbone ports (isolated layout)", () => {
    const p = backbonePurposesForMode("free");
    expect(p.has("bb_free1_ss2022")).toBe(true);
    expect(p.has("bb_tier1_reality")).toBe(true);
    expect(p.has("bb_xray_api_in")).toBe(true);
    expect(p.has("bb_tier5_portal_in")).toBe(true);
  });

  test("auto includes both families", () => {
    const p = backbonePurposesForMode("auto");
    expect(p.has("bb_free1_ss2022")).toBe(true);
    expect(p.has("bb_tier1_reality")).toBe(true);
  });

  test("chain gateway ports are opt-in", () => {
    expect(backbonePurposesForMode("censored").has("bb_chain_gw")).toBe(false);
    expect(backbonePurposesForMode("censored", { includeChainGateway: true }).has("bb_chain_gw")).toBe(
      true,
    );
  });
});