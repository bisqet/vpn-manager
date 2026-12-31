import { isThroneUserAgent } from "./subscriptionUa";

export const THRONE_ROUTE_PROFILE_NAME = "VPN Manager";

/** Omit `routing` response header above this size (nginx upstream header limits). */
export const THRONE_ROUTE_HEADER_MAX_BYTES = 3000;

export type ThroneRouteOutbound = "proxy" | "direct" | "block";

export type ThroneRouteProfile = {
  kind: "throne-route-profile";
  v: 1;
  name: string;
  default_outbound: ThroneRouteOutbound;
  rules: ThroneRouteRule[];
};

export type ThroneRouteRule = {
  name: string;
  type: "custom";
  action: "route";
  outbound: ThroneRouteOutbound;
  ip_is_private?: boolean;
  ip_cidr?: string[];
  domain_suffix?: string[];
};

export function buildThroneRouteProfile(): ThroneRouteProfile {
  return {
    kind: "throne-route-profile",
    v: 1,
    name: THRONE_ROUTE_PROFILE_NAME,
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
  };
}

export function encodeThroneRouteLink(profile: ThroneRouteProfile): string {
  const json = JSON.stringify(profile);
  const b64 = Buffer.from(json, "utf8").toString("base64url");
  return `throne://route/${b64}`;
}

export function decodeThroneRouteLink(link: string): ThroneRouteProfile {
  const prefix = "throne://route/";
  const trimmed = link.trim();
  if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new Error("Not a throne route link");
  }
  const payload = trimmed.slice(prefix.length);
  const json = Buffer.from(payload, "base64url").toString("utf8");
  return JSON.parse(json) as ThroneRouteProfile;
}

export function throneRouteRoutingHeaderValue(
  profile: ThroneRouteProfile = buildThroneRouteProfile(),
): string | undefined {
  const link = encodeThroneRouteLink(profile);
  if (link.length > THRONE_ROUTE_HEADER_MAX_BYTES) {
    return undefined;
  }
  return link;
}

export function applyThroneSubscriptionRoutingHeader(
  headers: Record<string, string>,
  userAgent: string | null | undefined,
  includedChainCount: number,
): void {
  if (includedChainCount < 1 || !isThroneUserAgent(userAgent)) {
    return;
  }
  const routing = throneRouteRoutingHeaderValue();
  if (routing) {
    headers.routing = routing;
  }
}