import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { UDP_BRIDGE_SOCKS_PORT } from "./constants";
import { backboneVlessUuidFromSyncKey } from "./vlessUuid";

export function renderBackboneUdpBridgeJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): string {
  const exitIp = config.exitAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const hy2Port = config.ratholeServices?.find((s) => s.name === "hy2")?.exitLocalPort ?? 443;
  const tuicPort = config.ratholeServices?.find((s) => s.name === "tuic")?.exitLocalPort ?? 15831;
  const sni = config.exitAddresses.tlsName ?? "example.com";

  const doc = {
    log: { level: "warn", timestamp: true },
    inbounds: [
      {
        type: "socks",
        tag: "bridge-in",
        listen: "127.0.0.1",
        listen_port: UDP_BRIDGE_SOCKS_PORT,
      },
    ],
    outbounds: [
      {
        type: "hysteria2",
        tag: "hy2-out",
        server: exitIp,
        server_port: hy2Port,
        password: uuid,
        obfs: { type: "salamander", password: secrets.hy2ObfsPassword ?? "obfs" },
        tls: { enabled: true, server_name: sni, insecure: true },
      },
      {
        type: "tuic",
        tag: "tuic-out",
        server: exitIp,
        server_port: tuicPort,
        uuid,
        password: uuid,
        heartbeat: "10s",
        zero_rtt_handshake: true,
        tls: { enabled: true, server_name: sni, alpn: ["h3"] },
      },
      { type: "direct", tag: "direct" },
    ],
    route: {
      rules: [
        { network: "udp", outbound: "hy2-out" },
        { outbound: "tuic-out" },
      ],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}