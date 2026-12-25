import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "../relayRenderGuards";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  BACKBONE_UDP_HY2_LISTEN_PORT,
  BACKBONE_UDP_TUIC_LISTEN_PORT,
} from "./constants";
import { backboneVlessUuidFromSyncKey } from "./vlessUuid";

/** Exit sing-box listeners for tier3/tier4 backbone (not subscriber test-hy2 / test-tuic sidecars). */
export function renderBackboneUdpExitJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): string {
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const obfs = requireHy2ObfsSecrets(secrets, config, "hy2");
  const { certPath, keyPath } = requireTuicTlsPaths(secrets, config);
  const tlsName = config.exitAddresses.tlsName?.trim() || "example.com";

  const doc = {
    log: { level: "warn", timestamp: true },
    inbounds: [
      {
        type: "hysteria2",
        tag: "backbone-hy2-in",
        listen: "::",
        listen_port: BACKBONE_UDP_HY2_LISTEN_PORT,
        users: [{ password: uuid }],
        obfs: { type: "salamander", password: obfs },
        tls: {
          enabled: true,
          certificate_path: certPath,
          key_path: keyPath,
          server_name: tlsName,
        },
      },
      {
        type: "tuic",
        tag: "backbone-tuic-in",
        listen: "::",
        listen_port: BACKBONE_UDP_TUIC_LISTEN_PORT,
        users: [{ uuid, password: uuid, name: "backbone@entry" }],
        tls: {
          enabled: true,
          certificate_path: certPath,
          key_path: keyPath,
          server_name: tlsName,
          alpn: ["h3"],
        },
      },
    ],
    outbounds: [{ type: "direct", tag: "direct" }],
    route: {
      rules: [
        { inbound: ["backbone-hy2-in"], outbound: "direct" },
        { inbound: ["backbone-tuic-in"], outbound: "direct" },
      ],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}