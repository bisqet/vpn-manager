import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  BACKBONE_UDP_HY2_LISTEN_PORT,
  BACKBONE_UDP_TUIC_LISTEN_PORT,
  UDP_BRIDGE_HY2_SOCKS_PORT,
  UDP_BRIDGE_TUIC_SOCKS_PORT,
} from "./constants";
import { backboneVlessUuidFromSyncKey } from "./vlessUuid";

export function renderBackboneUdpBridgeJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): string {
  const exitIp = config.exitAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const sni = config.exitAddresses.tlsName?.trim() || "example.com";

  const doc = {
    log: { level: "warn", timestamp: true },
    inbounds: [
      {
        type: "socks",
        tag: "bridge-hy2-in",
        listen: "127.0.0.1",
        listen_port: UDP_BRIDGE_HY2_SOCKS_PORT,
      },
      {
        type: "socks",
        tag: "bridge-tuic-in",
        listen: "127.0.0.1",
        listen_port: UDP_BRIDGE_TUIC_SOCKS_PORT,
      },
    ],
    outbounds: [
      {
        type: "hysteria2",
        tag: "hy2-out",
        server: exitIp,
        server_port: BACKBONE_UDP_HY2_LISTEN_PORT,
        password: uuid,
        obfs: { type: "salamander", password: secrets.hy2ObfsPassword ?? "obfs" },
        tls: { enabled: true, server_name: sni, insecure: true },
      },
      {
        type: "tuic",
        tag: "tuic-out",
        server: exitIp,
        server_port: BACKBONE_UDP_TUIC_LISTEN_PORT,
        uuid,
        password: uuid,
        heartbeat: "10s",
        zero_rtt_handshake: true,
        tls: { enabled: true, server_name: sni, insecure: true, alpn: ["h3"] },
      },
      { type: "direct", tag: "direct" },
    ],
    route: {
      rules: [
        { inbound: ["bridge-hy2-in"], outbound: "hy2-out" },
        { inbound: ["bridge-tuic-in"], outbound: "tuic-out" },
      ],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}