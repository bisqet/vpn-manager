import { isIsolatedRelayPair } from "./isolatedRelay";
import type { RelayPairConfig } from "./types";

export type PanelInboundKind =
  | "vision-reality-tcp"
  | "xreality-reality-tcp"
  | "yahoo-reality-tcp"
  | "selfsteal-reality-tcp"
  | "vision-reality-xhttp"
  | "yahoo-reality-h3"
  | "xhttp-tls";

export type RelayPanelInboundDef = {
  tag: string;
  port: number;
  remark: string;
  kind: PanelInboundKind;
};

/** Full TCP/QUIC exit listener set forwarded via rathole (reference parity). */
export function relayExitPanelInboundCatalog(config: RelayPairConfig): RelayPanelInboundDef[] {
  const custom = config.adoption?.panelCatalog;
  if (custom?.length) {
    return custom.map((c) => ({
      tag: c.tag,
      port: c.port,
      remark: c.remark,
      kind: c.kind as PanelInboundKind,
    }));
  }
  const tlsName = config.exitAddresses.tlsName ?? "relay.example";
  void tlsName;

  const exitPort = (purpose: string, legacy: number): number => {
    if (isIsolatedRelayPair(config) && config.allocatedPorts?.exit[purpose]) {
      return config.allocatedPorts.exit[purpose]!.port;
    }
    return legacy;
  };

  return [
    { tag: "relay-vision", port: exitPort("vision", 9443), remark: "vpnmgr-vision", kind: "vision-reality-tcp" },
    { tag: "relay-xreality", port: exitPort("xreality", 2053), remark: "vpnmgr-xreality", kind: "xreality-reality-tcp" },
    { tag: "relay-yahoo", port: exitPort("yahoo", 51468), remark: "vpnmgr-yahoo", kind: "yahoo-reality-tcp" },
    {
      tag: "relay-selfsteal",
      port: exitPort("selfsteal", 8443),
      remark: "vpnmgr-selfsteal",
      kind: "selfsteal-reality-tcp",
    },
    {
      tag: "relay-xhttp",
      port: exitPort("yahoo_slitok", 42801),
      remark: "vpnmgr-xhttp",
      kind: "vision-reality-xhttp",
    },
    { tag: "relay-h3", port: exitPort("h3", 17443), remark: "vpnmgr-h3", kind: "yahoo-reality-h3" },
  ];
}
