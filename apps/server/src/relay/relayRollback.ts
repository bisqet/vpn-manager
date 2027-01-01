import {
  buildRestartUnitsShell,
  buildRollbackScript,
  entryNginxPathsChanged,
  exitNginxPathsChanged,
  relayNginxConfPathsChanged,
  entryRelayUnitNames,
  entryRelayUnitNamesForContext,
  exitRelayUnitNames,
  exitRestartUnitsForChangedPaths,
  exitRelayUnitNamesForContext,
  entryRestartUnitsForChangedPaths,
  relayBackupPathsForSide,
  rollbackStackRestartUnits,
} from "./relayApplyPaths";
import {
  exitRollbackRestartUnitsForChangedPaths,
  RELAY_PROTECTED_SYSTEMD_UNITS,
  renderClearUnitRuntimeStampShell,
} from "./relayUnitRuntimeApply";
import type { RelayRenderContext } from "./relayRenderContext";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { MGMT_PORTAL_CONFIG_PATH, MGMT_PORTAL_SERVICE_NAME } from "../vpn/mgmtTunnelConfig";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { isTieredIsolatedPair } from "./isolatedRelay";
import { pairFwScriptPath } from "./relayRenderContext";
import {
  backboneUfwCommentTag,
  renderIsolatedFwRollbackCleanupShell,
} from "./isolatedRelayFirewall";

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
    renderCtx?: RelayRenderContext;
    /** Legacy conversion stage apply audit: never reload nginx on rollback. */
    conversionParallelStage?: boolean;
  },
): string {
  const renderCtx = opts?.renderCtx;
  const paths =
    opts?.backupPaths && opts.backupPaths.length > 0
      ? [...new Set(opts.backupPaths)]
      : relayBackupPathsForSide(side, config, secrets, renderCtx);
  const dockerE2e = opts?.dockerE2e ?? config.relayE2eDockerMode === true;
  const changed = opts?.changedPaths ?? new Set<string>();
  const xrayTieredBackbone = opts?.xrayTieredBackbone ?? usesXrayTieredBackbone(config);
  const restartMgmtPortal =
    changed.has(MGMT_PORTAL_CONFIG_PATH) ||
    changed.has(`/etc/systemd/system/${MGMT_PORTAL_SERVICE_NAME}`);
  const manualIsolatedRollback = renderCtx != null && opts?.changedPaths === undefined;
  const pathBased =
    opts?.restartedUnits ??
    (manualIsolatedRollback
      ? side === "entry"
        ? entryRelayUnitNamesForContext(renderCtx)
        : exitRelayUnitNamesForContext(renderCtx, config)
      : side === "entry"
        ? entryRestartUnitsForChangedPaths(changed, renderCtx)
        : [
            ...exitRestartUnitsForChangedPaths(changed, {
              backboneActive: opts?.backboneActive,
              xrayTieredBackbone,
              renderCtx,
              config,
              secrets,
            }),
            ...exitRollbackRestartUnitsForChangedPaths(changed, {
              backboneActive: opts?.backboneActive,
              xrayTieredBackbone,
              renderCtx,
              config,
              secrets,
            }),
          ]);
  const restarted = [
    ...new Set([
      ...rollbackStackRestartUnits(side, {
        xrayTieredBackbone,
        renderCtx,
        config,
        restartMgmtPortal: renderCtx != null ? restartMgmtPortal : undefined,
      }),
      ...pathBased,
    ]),
  ];
  const exitSidecarRollbackUnits =
    side === "exit" && !manualIsolatedRollback
      ? exitRollbackRestartUnitsForChangedPaths(changed, {
          backboneActive: opts?.backboneActive,
          xrayTieredBackbone,
          renderCtx,
          config,
          secrets,
        })
      : [];
  const runtimeStampClearUnits = restarted.filter((u) => !RELAY_PROTECTED_SYSTEMD_UNITS.has(u));
  const stampClear =
    runtimeStampClearUnits.length > 0
      ? renderClearUnitRuntimeStampShell(runtimeStampClearUnits, renderCtx)
      : "";
  const restartUnits = restarted;
  const units =
    dockerE2e && side === "entry"
      ? `# docker e2e: restore files only (stack left to proof harness)\n`
      : `${stampClear}${buildRestartUnitsShell(restartUnits, {
          daemonReload: false,
          skipMissingUnits: !(dockerE2e && side === "exit"),
        })}`;
  const unitNames =
    side === "entry"
      ? renderCtx
        ? entryRelayUnitNamesForContext(renderCtx)
        : entryRelayUnitNames()
      : renderCtx
        ? exitRelayUnitNamesForContext(renderCtx, config)
        : exitRelayUnitNames();
  const manualRollback = opts == null || !("changedPaths" in opts);
  const nginxReload: boolean | "manifest" =
    opts?.conversionParallelStage === true
      ? false
      : manualRollback || manualIsolatedRollback
        ? "manifest"
        : side === "entry"
          ? entryNginxPathsChanged(changed)
          : relayNginxConfPathsChanged(changed) ||
            paths.some(
              (p) => p.startsWith("/etc/nginx/conf.d/vpn-manager-cdn") && p.endsWith(".conf"),
            ) ||
            (renderCtx && isTieredIsolatedPair(config) ? exitNginxPathsChanged(changed) : false);
  let script = buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload,
  });
  if (renderCtx && isTieredIsolatedPair(config)) {
    const fwEsc = (p: string) => p.replace(/'/g, `'\\''`);
    if (side === "entry") {
      const fw = pairFwScriptPath(renderCtx, "entry");
      const chain = renderCtx.entry.iptablesChain;
      const tags = [
        renderCtx.entry.ufwCommentTag,
        backboneUfwCommentTag(renderCtx.bbNs, "entry"),
      ];
      const cleanup = renderIsolatedFwRollbackCleanupShell({ chain, ufwTags: tags });
      script += `
if [ -x '${fwEsc(fw)}' ]; then
  '${fwEsc(fw)}'
else
${cleanup}
fi
`;
    } else {
      const fw = pairFwScriptPath(renderCtx, "exit");
      const tags = [backboneUfwCommentTag(renderCtx.bbNs, "exit"), renderCtx.exit.ufwCommentTag];
      const cleanup = renderIsolatedFwRollbackCleanupShell({
        chain: renderCtx.exit.iptablesChain,
        ufwTags: tags,
      });
      script += `
if [ -x '${fwEsc(fw)}' ]; then
  '${fwEsc(fw)}'
else
${cleanup}
fi
`;
    }
  }
  return script;
}