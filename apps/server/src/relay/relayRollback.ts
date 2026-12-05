import { buildRollbackScript } from "./relayApplyPaths";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { renderedRelayRemotePaths } from "./relayApplyPaths";

export function buildRelayRollbackScript(
  stamp: string,
  side: "entry" | "exit",
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): string {
  const paths = renderedRelayRemotePaths(config, secrets)[side];
  const restart =
    side === "entry"
      ? "systemctl daemon-reload\nsystemctl restart vpn-relay.service vpn-fast.service vpn-relay-fw.service vpn-subs-http.service 2>/dev/null || true"
      : "systemctl daemon-reload\nsystemctl restart vpn-relay.service vpn-fast.service vpn-backbone-watch.service test-hy2.service test-hy2-b.service test-tuic.service test-selfsteal-caddy.service vpn-ruexit-fw.service 2>/dev/null || true";
  return buildRollbackScript(stamp, paths, restart);
}