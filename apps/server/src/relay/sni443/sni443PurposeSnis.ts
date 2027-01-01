import type { Database } from "bun:sqlite";
import type { RelayRenderContext } from "../relayRenderContext";
import type { RelayPairConfig } from "../types";
import type { PanelInboundKind } from "../relayPanelInboundCatalog";
import { SNI443_ALL_TCP_PROTOCOLS, type Sni443TcpProtocol } from "./constants";
import { effectiveRealitySni } from "./resolveSni";

export type Sni443SniResolveOpts = {
  ctx?: RelayRenderContext;
  db?: Database;
  pairId?: number;
};

/** Same SNI per purpose as stream front map (`buildStreamFrontRoutesFromHost`). */
export function resolveSni443PurposeSnis(
  config: RelayPairConfig,
  opts?: Sni443SniResolveOpts,
): Record<Sni443TcpProtocol, string> {
  const out = {} as Record<Sni443TcpProtocol, string>;
  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    out[purpose] = effectiveRealitySni(config, purpose, opts?.ctx, opts?.db, opts?.pairId);
  }
  return out;
}

export function streamUpstreamNameForPurpose(pairId: number, purpose: Sni443TcpProtocol): string {
  const safe = purpose.replace(/[^a-z0-9_]/gi, "_");
  return `p${pairId}_${safe}`;
}

export function sni443PurposeForPanelInboundKind(kind: PanelInboundKind): Sni443TcpProtocol | null {
  switch (kind) {
    case "vision-reality-tcp":
    case "vision-reality-xhttp":
      return "vision";
    case "yahoo-reality-tcp":
    case "yahoo-reality-h3":
      return "yahoo";
    case "xreality-reality-tcp":
      return "xreality";
    case "selfsteal-reality-tcp":
      return "selfsteal";
    case "xhttp-tls":
      return null;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export type Sni443SubscriberProfilePurpose = "vision" | "tcpReality" | "xhttpReality" | "xhttpSelfsteal";

export function sni443PurposeForSubscriberProfile(
  profile: Sni443SubscriberProfilePurpose,
): Sni443TcpProtocol {
  switch (profile) {
    case "vision":
      return "vision";
    case "tcpReality":
      return "yahoo";
    case "xhttpReality":
      return "xreality";
    case "xhttpSelfsteal":
      return "selfsteal";
    default: {
      const _exhaustive: never = profile;
      return _exhaustive;
    }
  }
}

/** Reserved stream map keys that must not appear as website/route SNIs. */
export const SNI443_STREAM_MAP_RESERVED = new Set(["hostnames", "default", "https_proxy_hop"]);

export function isReservedSni443MapKey(sni: string): boolean {
  return SNI443_STREAM_MAP_RESERVED.has(sni.trim().toLowerCase());
}