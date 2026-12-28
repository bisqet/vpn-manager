import {
  buildRestartUnitsShell,
  buildRollbackScript,
  entryNginxPathsChanged,
  relayNginxConfPathsChanged,
  entryRelayUnitNames,
  entryRestartUnitsForChangedPaths,
  exitRelayUnitNames,
  exitRestartUnitsForChangedPaths,
  relayBackupPathsForSide,
  rollbackStackRestartUnits,
} from "./relayApplyPaths";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";

export function buildRelayRollbackScript(
  stamp: string,
  side: "entry" | "exit",
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: {
    /** Paths backed up for this apply (includes CDN nginx); overrides default relayBackupPathsForSide list. */
    backupPaths?: string[];
    createdPaths?: string[];
    dockerE2e?: boolean;
    changedPaths?: Set<string>;
    backboneActive?: "v4" | "v6";
    restartedUnits?: string[];
    xrayTieredBackbone?: boolean;
  },
): string {
  const paths =
    opts?.backupPaths && opts.backupPaths.length > 0
      ? [...new Set(opts.backupPaths)]
      : relayBackupPathsForSide(side, config, secrets);
  const dockerE2e = opts?.dockerE2e ?? config.relayE2eDockerMode === true;
  const changed = opts?.changedPaths ?? new Set<string>();
  const xrayTieredBackbone = opts?.xrayTieredBackbone ?? usesXrayTieredBackbone(config);
  const pathBased =
    opts?.restartedUnits ??
    (side === "entry"
      ? entryRestartUnitsForChangedPaths(changed)
      : exitRestartUnitsForChangedPaths(changed, {
          backboneActive: opts?.backboneActive,
          xrayTieredBackbone,
        }));
  const restarted = [
    ...new Set([
      ...rollbackStackRestartUnits(side, { xrayTieredBackbone }),
      ...pathBased,
    ]),
  ];
  const units = dockerE2e
    ? `# docker e2e: restore files only (stack left to proof harness)\n`
    : buildRestartUnitsShell(restarted, { daemonReload: false, skipMissingUnits: true });
  const unitNames = side === "entry" ? entryRelayUnitNames() : exitRelayUnitNames();
  const manualRollback = opts == null || !("changedPaths" in opts);
  const nginxReload: boolean | "manifest" = manualRollback
    ? "manifest"
    : side === "entry"
      ? entryNginxPathsChanged(changed)
      : relayNginxConfPathsChanged(changed) ||
        paths.some(
          (p) => p.startsWith("/etc/nginx/conf.d/vpn-manager-cdn") && p.endsWith(".conf"),
        );
  return buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload,
  });
}