import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "../relayRenderGuards";
import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { backboneVlessUuidFromSyncKey } from "./vlessUuid";

/** Exit sing-box listeners for tier3/tier4 backbone (not subscriber test-hy2 / test-tuic sidecars). */
export function renderBackboneUdpExitJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx: RelayRenderContext,
): string {
  const layout = backboneLayout(ctx);
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const obfs = requireHy2ObfsSecrets(secrets, config, "hy2");
  const tlsOverride =
    config.sidecarTls?.certPath?.trim() && config.sidecarTls?.keyPath?.trim()
      ? { certPath: config.sidecarTls.certPath.trim(), keyPath: config.sidecarTls.keyPath.trim() }
      : null;
  const { certPath, keyPath } =
    tlsOverride ??
    (config.allocatedPorts
      ? { certPath: `${layout.exitEtc}/udp-tls.crt`, keyPath: `${layout.exitEtc}/udp-tls.key` }
      : requireTuicTlsPaths(secrets, config, ctx));
  const tlsName = config.exitAddresses.tlsName?.trim() || "example.com";

  const doc = {
    log: { level: "warn", timestamp: true },
    inbounds: [
      {
        type: "hysteria2",
        tag: "backbone-hy2-in",
        listen: "::",
        listen_port: layout.tier3Hy2Port,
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
        listen_port: layout.tier4TuicPort,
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