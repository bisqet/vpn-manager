import { RELAY_ETC_DIR } from "./defaults";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import { renderBackboneWatchShell } from "./backboneWatch";
import { renderEntryRelayFirewallScript } from "./entryRelayFirewall";
import { renderRatholeClientToml, renderRatholeServerToml, validateRatholeServicePorts } from "./ratholeToml";
import { entryRoutingListsFromConfig, isSidecarPathSkipped, type EntryRoutingLists } from "./liveImportMerge";
import type { SidecarSubscriber } from "./relaySidecarAuth";
import type { RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";
import {
  resolveRelayRenderContext,
  type RelayRenderContext,
  type RelayRenderPairIds,
} from "./relayRenderContext";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { renderXrayTieredEntryFiles, renderXrayTieredExitFiles } from "./xrayTieredBackbone/renderBundle";

export type RelayRenderedBundle = {
  /** Relative path under /etc/vpn-relay or install target → file contents */
  files: Record<string, string>;
};

function bb(config: RelayPairConfig): RelayBackboneParams {
  return config.backbone!;
}

export function renderEntryRelayFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  entryLists?: EntryRoutingLists,
  _subscribers?: SidecarSubscriber[],
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
): RelayRenderedBundle {
  void entryLists;
  const backbone = bb(config);
  const reserved = config.reserved?.entryReservedTcp ?? [80, 443];
  validateRatholeServicePorts(config.ratholeServices ?? [], reserved);

  const files: Record<string, string> = {};
  if (usesXrayTieredBackbone(config)) {
    const renderCtx = resolveRelayRenderContext(config, ctx, pairIds);
    Object.assign(
      files,
      filterSkippedPaths(config, renderXrayTieredEntryFiles(config, secrets, renderCtx)),
    );
    files["/etc/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
    const fwSnap = config.adoption?.entryVpnRelayFwScriptSnapshot;
    files["/usr/local/sbin/vpn-relay-fw.sh"] =
      fwSnap !== undefined && fwSnap !== ""
        ? fwSnap
        : renderEntryRelayFirewallScript({
            exitIpv4: config.exitAddresses.ipv4,
            exitIpv6: config.exitAddresses.ipv6,
            ratholeControlPort: backbone.ratholeControlPort,
          });
    Object.assign(files, filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets)));
    return { files };
  }
  const serverSnap = config.adoption?.entryRatholeServerTomlSnapshot;
  files[`${RELAY_ETC_DIR}/rathole-server.toml`] =
    serverSnap !== undefined && serverSnap !== "" ? serverSnap : renderRatholeServerToml(config, secrets, backbone);
  files["/etc/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
  const fwSnap = config.adoption?.entryVpnRelayFwScriptSnapshot;
  files["/usr/local/sbin/vpn-relay-fw.sh"] =
    fwSnap !== undefined && fwSnap !== ""
      ? fwSnap
      : renderEntryRelayFirewallScript({
          exitIpv4: config.exitAddresses.ipv4,
          exitIpv6: config.exitAddresses.ipv6,
          ratholeControlPort: backbone.ratholeControlPort,
        });
  Object.assign(files, filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets)));
  return { files };
}

export function renderExitRelayFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
): RelayRenderedBundle {
  const backbone = bb(config);
  const files: Record<string, string> = {};

  if (usesXrayTieredBackbone(config)) {
    const renderCtx = resolveRelayRenderContext(config, ctx, pairIds);
    Object.assign(
      files,
      filterSkippedPaths(config, renderXrayTieredExitFiles(config, secrets, renderCtx)),
    );
    files["/root/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
    Object.assign(files, filterSkippedPaths(config, renderExitProvisionExtras(config, secrets, [], opts)));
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
  files["/root/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
  Object.assign(files, filterSkippedPaths(config, renderExitProvisionExtras(config, secrets, [], opts)));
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