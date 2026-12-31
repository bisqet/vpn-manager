import { describe, expect, test } from "bun:test";
import {
  THRONE_ROUTE_HEADER_MAX_BYTES,
  buildThroneRouteProfile,
  decodeThroneRouteLink,
  encodeThroneRouteLink,
  applyThroneSubscriptionRoutingHeader,
  throneRouteRoutingHeaderValue,
} from "./throneSubscriptionRouting";

describe("throneSubscriptionRouting", () => {
  test("buildThroneRouteProfile matches Throne throne-route-profile schema", () => {
    expect(buildThroneRouteProfile()).toEqual({
      kind: "throne-route-profile",
      v: 1,
      name: "VPN Manager",
      default_outbound: "proxy",
      rules: [
        {
          name: "VPN Manager local network",
          type: "custom",
          action: "route",
          ip_is_private: true,
          outbound: "direct",
        },
      ],
    });
  });

  test("encodeThroneRouteLink uses base64url without padding and round-trips", () => {
    const profile = buildThroneRouteProfile();
    const link = encodeThroneRouteLink(profile);
    expect(link.startsWith("throne://route/")).toBe(true);
    const b64 = link.slice("throne://route/".length);
    expect(b64.endsWith("=")).toBe(false);
    expect(decodeThroneRouteLink(link)).toEqual(profile);
  });

  test("default profile stays within header size cap", () => {
    const link = encodeThroneRouteLink(buildThroneRouteProfile());
    expect(link.length).toBeLessThanOrEqual(THRONE_ROUTE_HEADER_MAX_BYTES);
  });

  test("omits routing header value when encoded link exceeds size cap", () => {
    const huge: ReturnType<typeof buildThroneRouteProfile> = {
      kind: "throne-route-profile",
      v: 1,
      name: "VPN Manager",
      default_outbound: "proxy",
      rules: [
        {
          name: "x".repeat(200),
          type: "custom",
          action: "route",
          outbound: "direct",
          domain_suffix: ["." + "y".repeat(5000)],
        },
      ],
    };
    expect(encodeThroneRouteLink(huge).length).toBeGreaterThan(THRONE_ROUTE_HEADER_MAX_BYTES);
    expect(throneRouteRoutingHeaderValue(huge)).toBeUndefined();
  });

  test("applyThroneSubscriptionRoutingHeader skips non-Throne UA and zero chains", () => {
    const headers: Record<string, string> = {};
    applyThroneSubscriptionRoutingHeader(headers, "nekoray/4", 1);
    expect(headers.routing).toBeUndefined();
    applyThroneSubscriptionRoutingHeader(headers, "Throne/1.4.1", 0);
    expect(headers.routing).toBeUndefined();
    applyThroneSubscriptionRoutingHeader(headers, "Throne/1.4.1", 1);
    expect(headers.routing).toMatch(/^throne:\/\/route\//);
  });
});