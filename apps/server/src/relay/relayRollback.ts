import {
  buildRestartUnitsShell,
  buildRollbackScript,
  entryNginxPathsChanged,
  exitNginxPathsChanged,
  entryRelayUnitNamesForContext,
  entryRestartUnitsForChangedPaths,
  exitRelayUnitNamesForContext,
  exitRestartUnitsForChangedPaths,
  relayBackupPathsForSide,
  rollbackStackRestartUnits,
} from "./relayApplyPaths";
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
    createdPaths?: string[];
    dockerE2e?: boolean;
    changedPaths?: Set<string>;
    backboneActive?: "v4" | "v6";
    restartedUnits?: string[];
    xrayTieredBackbone?: boolean;
    renderCtx?: RelayRenderContext;
  },
): string {
  const renderCtx = opts?.renderCtx;
  const paths = relayBackupPathsForSide(side, config, secrets, renderCtx);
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
        : exitRestartUnitsForChangedPaths(changed, {
            backboneActive: opts?.backboneActive,
            xrayTieredBackbone,
            renderCtx,
            config,
          }));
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
  const units = dockerE2e
    ? `# docker e2e: restore files only (stack left to proof harness)\n`
    : buildRestartUnitsShell(restarted, { daemonReload: false, skipMissingUnits: true });
  const unitNames =
    side === "entry"
      ? entryRelayUnitNamesForContext(renderCtx)
      : exitRelayUnitNamesForContext(renderCtx, config);
  const nginxReload =
    side === "entry"
      ? entryNginxPathsChanged(changed) || manualIsolatedRollback
      : manualIsolatedRollback ||
        (renderCtx && isTieredIsolatedPair(config)
          ? exitNginxPathsChanged(changed)
          : false);
  let script = buildRollbackScript(stamp, paths, units, {
    createdPaths: opts?.createdPaths,
    unitNames,
    nginxReload,
  });
  if (renderCtx && isTieredIsolatedPair(config)) {
    const created = new Set(opts?.createdPaths ?? []);
    const sshPort = 22;
    if (side === "entry") {
      const fw = pairFwScriptPath(renderCtx, "entry");
      const chain = renderCtx.entry.iptablesChain;
      const tags = [
        renderCtx.entry.ufwCommentTag,
        backboneUfwCommentTag(renderCtx.bbNs, "entry"),
      ];
      script += `\n${created.has(fw) ? renderIsolatedFwRollbackCleanupShell({ chain, ufwTags: tags, sshPort }) : `[ -x '${fw.replace(/'/g, `'\\''`)}' ] && '${fw.replace(/'/g, `'\\''`)}'\n`}`;
    } else {
      const fw = pairFwScriptPath(renderCtx, "exit");
      const tags = [backboneUfwCommentTag(renderCtx.bbNs, "exit"), renderCtx.exit.ufwCommentTag];
      script += `\n${created.has(fw) ? renderIsolatedFwRollbackCleanupShell({ chain: renderCtx.exit.iptablesChain, ufwTags: tags, sshPort }) : `[ -x '${fw.replace(/'/g, `'\\''`)}' ] && '${fw.replace(/'/g, `'\\''`)}'\n`}`;
    }
  }
  return script;
}