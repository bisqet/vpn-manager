import { describe, expect, test } from "bun:test";
import {
  countXrayDirectRulesBeforeBalancer,
  patchClashRuDirect,
  patchSingboxRuDirect,
  patchXrayRuDirect,
  ROUTING_DETECT_DOMAINS,
} from "./routingPatch";

const sampleXray = {
  routing: {
    rules: [{ type: "field", outboundTag: "direct" }, { type: "field", balancerTag: "auto" }],
  },
  dns: { servers: ["1.1.1.1"] },
};

describe("routingPatch", () => {
  test("patchXrayRuDirect is idempotent in direct-rule count", () => {
    const once = patchXrayRuDirect(sampleXray);
    const twice = patchXrayRuDirect(once);
    expect(countXrayDirectRulesBeforeBalancer(once)).toBe(countXrayDirectRulesBeforeBalancer(twice));
    expect(countXrayDirectRulesBeforeBalancer(once)).toBeGreaterThan(1);
  });

  test("includes VPN-detect domains", () => {
    const x = patchXrayRuDirect(sampleXray);
    const domains = x.routing.rules.find((r) => Array.isArray(r.domain))?.domain as string[];
    expect(domains.some((d) => d.includes(ROUTING_DETECT_DOMAINS[0]!))).toBe(true);
  });

  test("patchSingbox adds ru rule_set", () => {
    const s = patchSingboxRuDirect({
      dns: {},
      route: { rules: [{ ip_is_private: true }] },
    });
    expect(s.route.rule_set?.length).toBeGreaterThan(0);
  });

  test("patchSingbox tolerates missing dns/route", () => {
    const s = patchSingboxRuDirect({} as Parameters<typeof patchSingboxRuDirect>[0]);
    expect(Array.isArray(s.dns?.rules)).toBe(true);
    expect(Array.isArray(s.route?.rules)).toBe(true);
  });

  test("patchSingbox is idempotent and picks existing download_detour", () => {
    const once = patchSingboxRuDirect({
      dns: {},
      outbounds: [{ tag: "auto" }, { tag: "direct" }],
      route: { rules: [] },
    });
    const twice = patchSingboxRuDirect(once);
    expect(twice.route.rules).toHaveLength(1);
    const remote = (twice.route.rule_set as { type: string; download_detour?: string }[]).filter(
      (r) => r.type === "remote",
    );
    expect(remote.every((r) => r.download_detour === "auto")).toBe(true);
  });

  test("patchClash inserts before MATCH", () => {
    const c = patchClashRuDirect({ rules: ["MATCH,PROXY"], dns: {} });
    expect(c.rules[0]).toContain("DOMAIN-SUFFIX,ru,DIRECT");
    expect(c.rules[c.rules.length - 1]).toBe("MATCH,PROXY");
  });
});