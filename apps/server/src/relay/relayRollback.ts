import {
  buildRollbackScript,
  entryRelayUnitNames,
  exitRelayUnitNames,
  relayBackupPathsForSide,
} from "./relayApplyPaths";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

export function buildRelayRollbackScript(
  stamp: string,
  side: "entry" | "exit",
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { createdPaths?: string[] },
): string {
  const paths = relayBackupPathsForSide(side, config, secrets);
  const units = side === "entry" ? entryRestartUnitsScript() : exitRestartUnitsScript();
  const unitNames = side === "entry" ? entryRelayUnitNames() : exitRelayUnitNames();
  return buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload: side === "entry",
  });
}

function entryRestartUnitsScript(): string {
  return `systemctl daemon-reload
systemctl restart vpn-relay.service vpn-fast.service vpn-relay-fw.service vpn-subs-http.service 2>/dev/null || true
`;
}

function exitRestartUnitsScript(): string {
  return `systemctl daemon-reload
systemctl restart vpn-relay.service vpn-fast.service vpn-backbone-watch.service test-hy2.service test-hy2-b.service test-tuic.service test-selfsteal-caddy.service vpn-ruexit-fw.service 2>/dev/null || true
`;
}