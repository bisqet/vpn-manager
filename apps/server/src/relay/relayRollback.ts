import {
  buildRestartUnitsShell,
  buildRollbackScript,
  entryNginxPathsChanged,
  entryRelayUnitNames,
  entryRestartUnitsForChangedPaths,
  exitRelayUnitNames,
  exitRestartUnitsForChangedPaths,
  relayBackupPathsForSide,
} from "./relayApplyPaths";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

export function buildRelayRollbackScript(
  stamp: string,
  side: "entry" | "exit",
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: {
    createdPaths?: string[];
    dockerE2e?: boolean;
    changedPaths?: Set<string>;
    backboneActive?: "v4" | "v6";
    restartedUnits?: string[];
  },
): string {
  const paths = relayBackupPathsForSide(side, config, secrets);
  const dockerE2e = opts?.dockerE2e ?? config.relayE2eDockerMode === true;
  const changed = opts?.changedPaths ?? new Set<string>();
  const restarted =
    opts?.restartedUnits ??
    (side === "entry"
      ? entryRestartUnitsForChangedPaths(changed)
      : exitRestartUnitsForChangedPaths(changed, { backboneActive: opts?.backboneActive }));
  const units = dockerE2e
    ? `# docker e2e: restore files only (stack left to proof harness)\n`
    : buildRestartUnitsShell(restarted, { skipMissingUnits: true });
  const unitNames = side === "entry" ? entryRelayUnitNames() : exitRelayUnitNames();
  const nginxReload = side === "entry" && entryNginxPathsChanged(changed);
  return buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload,
  });
}