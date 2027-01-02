import { RELAY_ETC_DIR } from "./defaults";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import { renderBackboneWatchShell } from "./backboneWatch";
import { renderEntryRelayFirewallScript } from "./entryRelayFirewall";
import { isTieredIsolatedPair } from "./isolatedRelay";
import {
  renderIsolatedEntryFirewallScript,
  renderIsolatedExitFirewallScript,
} from "./isolatedRelayFirewall";
import { renderRatholeClientToml, renderRatholeServerToml, validateRatholeServicePorts } from "./ratholeToml";
import { entryRoutingListsFromConfig, isSidecarPathSkipped, type EntryRoutingLists } from "./liveImportMerge";
import type { SidecarSubscriber } from "./relaySidecarAuth";
import type { RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";
import {
  exitSubsSyncKeyPath,
  pairFwScriptPath,
  resolveRelayRenderContext,
  subsSyncKeyPath,
  type RelayRenderContext,
  type RelayRenderPairIds,
} from "./relayRenderContext";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import { isolatedSkipsPerPairSubsPipeline } from "./isolatedRelay";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { renderXrayTieredEntryFiles, renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";
import { planEntryTermination, type EntryTerminationPlan } from "./relayEntryTermination";
import type { CompiledChainRouting } from "./chainRoutingCompile";

export type RelayRenderedBundle = {
  /** Relative path under /etc/vpn-relay or install target → file contents */
  files: Record<string, string>;
};

function bb(config: RelayPairConfig): RelayBackboneParams {
  return config.backbone!;
}

function resolvePathCtx(
  config: RelayPairConfig,
  renderCtx: RelayRenderContext,
  explicitCtx?: RelayRenderContext,
): RelayRenderContext | undefined {
  if (explicitCtx) return explicitCtx;
  if (config.allocatedPorts) return renderCtx;
  return undefined;
}

function renderEntryFirewallFiles(
  config: RelayPairConfig,
  backbone: RelayBackboneParams,
  pathCtx: RelayRenderContext | undefined,
  renderCtx: RelayRenderContext,
  effectiveBackboneMode?: EffectiveBackboneNetworkMode,
): Record<string, string> {
  const fwSnap = config.adoption?.entryVpnRelayFwScriptSnapshot;
  const fwScriptPath = pathCtx ? pairFwScriptPath(renderCtx, "entry") : "/usr/local/sbin/vpn-relay-fw.sh";
  const fwScript =
    fwSnap !== undefined && fwSnap !== ""
      ? fwSnap
      : pathCtx && isTieredIsolatedPair(config)
        ? renderIsolatedEntryFirewallScript({ config, ctx: renderCtx, effectiveBackboneMode })
        : renderEntryRelayFirewallScript({
            exitIpv4: config.exitAddresses.ipv4,
            exitIpv6: config.exitAddresses.ipv6,
            ratholeControlPort: backbone.ratholeControlPort,
            ...(pathCtx
              ? {
                  iptablesChain: renderCtx.entry.iptablesChain,
                  ufwCommentTag: renderCtx.entry.ufwCommentTag,
                }
              : {}),
          });
  const out: Record<string, string> = { [fwScriptPath]: fwScript };
  if (pathCtx) {
    const fwUnit = renderCtx.entry.systemd.entryRelayFw;
    out[`/etc/systemd/system/${fwUnit}`] = `[Unit]
Description=vpn-manager entry relay firewall (${renderCtx.pairNs})
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${fwScriptPath}

[Install]
WantedBy=multi-user.target
`;
  }
  return out;
}

export type EntryRelayRenderOpts = {
  effectiveBackboneMode?: EffectiveBackboneNetworkMode;
  terminationPlan?: EntryTerminationPlan;
  chainRouting?: CompiledChainRouting;
  persistedActiveTier?: string | null;
};

export function renderEntryRelayFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  entryLists?: EntryRoutingLists,
  subscribers?: SidecarSubscriber[],
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
  renderOpts?: EntryRelayRenderOpts,
): RelayRenderedBundle {
  void entryLists;
  const effectiveBackboneMode = renderOpts?.effectiveBackboneMode;
  const terminationPlan =
    renderOpts?.terminationPlan ?? (renderOpts?.chainRouting ? planEntryTermination(renderOpts.chainRouting, config, secrets) : undefined);
  const backbone = bb(config);
  const reserved = config.reserved?.entryReservedTcp ?? [80, 443];
  validateRatholeServicePorts(config.ratholeServices ?? [], reserved);

  const renderCtx = resolveRelayRenderContext(config, ctx, pairIds);
  const pathCtx = resolvePathCtx(config, renderCtx, ctx);
  const skipPerPairSubs = isolatedSkipsPerPairSubsPipeline(config);
  const entrySyncKey = pathCtx && !skipPerPairSubs ? subsSyncKeyPath(renderCtx) : "/etc/vpn-subs/synckey";

  const files: Record<string, string> = {};
  if (usesXrayTieredBackbone(config)) {
    Object.assign(
      files,
      filterSkippedPaths(
        config,
        renderXrayTieredEntryFiles(config, secrets, renderCtx, {
          effectiveBackboneMode,
          terminationPlan,
          chainRouting: renderOpts?.chainRouting,
          subscribers,
          persistedActiveTier: renderOpts?.persistedActiveTier,
        }),
      ),
    );
    if (!skipPerPairSubs) {
      files[entrySyncKey] = `${secrets.subscriptionSyncKey}\n`;
    }
    Object.assign(
      files,
      renderEntryFirewallFiles(config, backbone, pathCtx, renderCtx, effectiveBackboneMode),
    );
    if (!skipPerPairSubs) {
      Object.assign(
        files,
        filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets, pathCtx)),
      );
    }
    return { files };
  }
  const serverSnap = config.adoption?.entryRatholeServerTomlSnapshot;
  files[`${RELAY_ETC_DIR}/rathole-server.toml`] =
    serverSnap !== undefined && serverSnap !== "" ? serverSnap : renderRatholeServerToml(config, secrets, backbone);
  files[entrySyncKey] = `${secrets.subscriptionSyncKey}\n`;
  Object.assign(
    files,
    renderEntryFirewallFiles(config, backbone, pathCtx, renderCtx, effectiveBackboneMode),
  );
  Object.assign(
    files,
    filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets, pathCtx)),
  );
  return { files };
}

export function renderExitRelayFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
  exitRenderOpts?: EntryRelayRenderOpts,
): RelayRenderedBundle {
  const effectiveBackboneMode = exitRenderOpts?.effectiveBackboneMode;
  const terminationPlan =
    exitRenderOpts?.terminationPlan ??
    (exitRenderOpts?.chainRouting
      ? planEntryTermination(exitRenderOpts.chainRouting, config, secrets)
      : undefined);
  const backbone = bb(config);
  const files: Record<string, string> = {};

  const renderCtx = resolveRelayRenderContext(config, ctx, pairIds);
  const pathCtx = resolvePathCtx(config, renderCtx, ctx);
  const skipPerPairSubs = isolatedSkipsPerPairSubsPipeline(config);
  const exitSyncKey = pathCtx && !skipPerPairSubs ? exitSubsSyncKeyPath(renderCtx) : "/root/vpn-subs/synckey";

  if (usesXrayTieredBackbone(config)) {
    Object.assign(
      files,
      filterSkippedPaths(
        config,
        renderXrayTieredExitFiles(config, secrets, renderCtx, {
          effectiveBackboneMode,
          terminationPlan,
          chainRouting: exitRenderOpts?.chainRouting,
        }),
      ),
    );
    if (!skipPerPairSubs) {
      files[exitSyncKey] = `${secrets.subscriptionSyncKey}\n`;
    }
    Object.assign(
      files,
      filterSkippedPaths(
        config,
        renderExitProvisionExtras(config, secrets, [], opts, pathCtx, skipPerPairSubs),
      ),
    );
    if (pathCtx && isTieredIsolatedPair(config)) {
      files[pairFwScriptPath(renderCtx, "exit")] = renderIsolatedExitFirewallScript({
        config,
        ctx: renderCtx,
        effectiveBackboneMode,
      });
    }
    return { files };
  }

  const exitRatholeSnap: Record<"v4" | "v6", string | undefined> = {
    v4: config.adoption?.exitRatholeClientV4TomlSnapshot,
    v6: config.adoption?.exitRatholeClientV6TomlSnapshot,
  };
  for (const stack of ["v4", "v6"] as const) {
    try {
      const ratholeSnap = exitRatholeSnap[stack];
      files[`${RELAY_ETC_DIR}/rathole-client.${stack}.toml`] =
        ratholeSnap !== undefined && ratholeSnap !== ""
          ? ratholeSnap
          : renderRatholeClientToml(config, secrets, backbone, stack);
    } catch {
      if (stack === "v6" && !config.entryAddresses.ipv6) continue;
      throw new Error(`render failed for stack ${stack}`);
    }
  }

  const bbWatch = config.adoption?.exitVpnBackboneWatchScriptSnapshot?.trim();
  files["/usr/local/sbin/vpn-backbone-watch.sh"] =
    bbWatch ??
    renderBackboneWatchShell({
      entryIpv4: config.entryAddresses.ipv4,
      entryIpv6: config.entryAddresses.ipv6,
      controlPort: backbone.ratholeControlPort,
    });
  files[exitSyncKey] = `${secrets.subscriptionSyncKey}\n`;
  Object.assign(
    files,
    filterSkippedPaths(
      config,
      renderExitProvisionExtras(config, secrets, [], opts, pathCtx),
    ),
  );
  return { files };
}

function filterSkippedPaths(config: RelayPairConfig, files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, c] of Object.entries(files)) {
    if (isSidecarPathSkipped(config, p)) continue;
    out[p] = c;
  }
  return out;
}

/** Combined map for dry-run previews and tests. */
export function renderRelayBundle(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  entryLists?: EntryRoutingLists,
): RelayRenderedBundle {
  return {
    files: {
      ...renderEntryRelayFiles(config, secrets, entryLists).files,
      ...renderExitRelayFiles(config, secrets).files,
    },
  };
}