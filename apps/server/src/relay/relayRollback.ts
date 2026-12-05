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
  opts?: { createdPaths?: string[]; dockerE2e?: boolean },
): string {
  const paths = relayBackupPathsForSide(side, config, secrets);
  const dockerE2e = opts?.dockerE2e ?? config.relayE2eDockerMode === true;
  const units =
    side === "entry"
      ? entryRestartUnitsScript(dockerE2e)
      : exitRestartUnitsScript(dockerE2e);
  const unitNames = side === "entry" ? entryRelayUnitNames() : exitRelayUnitNames();
  return buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload: side === "entry",
  });
}

function entryRestartUnitsScript(dockerE2e: boolean): string {
  if (dockerE2e) {
    return `if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh entry; fi
`;
  }
  return `systemctl daemon-reload
systemctl restart vpn-relay.service vpn-fast.service vpn-relay-fw.service vpn-subs-http.service 2>/dev/null || true
`;
}

function exitRestartUnitsScript(dockerE2e: boolean): string {
  if (dockerE2e) {
    return `if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh exit; fi
`;
  }
  return `systemctl daemon-reload
systemctl restart vpn-relay.service vpn-fast.service vpn-backbone-watch.service test-hy2.service test-hy2-b.service test-tuic.service test-selfsteal-caddy.service vpn-ruexit-fw.service 2>/dev/null || true
`;
}