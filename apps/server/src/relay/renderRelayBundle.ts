import { RELAY_ETC_DIR } from "./defaults";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import { renderBackboneWatchShell } from "./backboneWatch";
import { renderEntryRelayFirewallScript } from "./entryRelayFirewall";
import { renderRatholeClientToml, renderRatholeServerToml, validateRatholeServicePorts } from "./ratholeToml";
import { entryRoutingListsFromConfig, isSidecarPathSkipped } from "./liveImportMerge";
import { entryFastJsonFromSnapshot } from "./entryFastJsonSnapshot";
import type { SidecarSubscriber } from "./relaySidecarAuth";
import { renderEntryFastJson, renderExitFastJson, type EntryRoutingLists } from "./singboxFast";
import type { RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";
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
  subscribers?: SidecarSubscriber[],
): RelayRenderedBundle {
  const lists = entryLists ?? entryRoutingListsFromConfig(config);
  const backbone = bb(config);
  const reserved = config.reserved?.entryReservedTcp ?? [80, 443];
  validateRatholeServicePorts(config.ratholeServices ?? [], reserved);

  const files: Record<string, string> = {};
  if (usesXrayTieredBackbone(config)) {
    Object.assign(files, filterSkippedPaths(config, renderXrayTieredEntryFiles(config, secrets)));
    const fastCheckSnap = config.adoption?.entryVpnFastCheckScriptSnapshot?.trim();
    files["/usr/local/sbin/vpn-fast-check.sh"] =
      fastCheckSnap ?? renderEntryFastBindCheck(backbone.wireguardPort);
    files[`${RELAY_ETC_DIR}/fast.json`] =
      config.adoption && secrets.entryFastJsonSnapshot
        ? entryFastJsonFromSnapshot(secrets.entryFastJsonSnapshot)
        : renderEntryFastJson(config, secrets, backbone, lists, subscribers ?? []);
    files["/etc/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
    const fwSnap = config.adoption?.entryVpnRelayFwScriptSnapshot;
    files["/usr/local/sbin/vpn-relay-fw.sh"] =
      fwSnap !== undefined && fwSnap !== ""
        ? fwSnap
        : renderEntryRelayFirewallScript({
            exitIpv4: config.exitAddresses.ipv4,
            exitIpv6: config.exitAddresses.ipv6,
            ratholeControlPort: backbone.ratholeControlPort,
            wireguardPort: backbone.wireguardPort,
          });
    Object.assign(files, filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets)));
    return { files };
  }
  const serverSnap = config.adoption?.entryRatholeServerTomlSnapshot;
  files[`${RELAY_ETC_DIR}/rathole-server.toml`] =
    serverSnap !== undefined && serverSnap !== "" ? serverSnap : renderRatholeServerToml(config, secrets, backbone);
  files[`${RELAY_ETC_DIR}/fast.json`] =
    config.adoption && secrets.entryFastJsonSnapshot
      ? entryFastJsonFromSnapshot(secrets.entryFastJsonSnapshot)
      : renderEntryFastJson(config, secrets, backbone, lists, subscribers ?? []);
  const fastCheckSnap = config.adoption?.entryVpnFastCheckScriptSnapshot?.trim();
  files["/usr/local/sbin/vpn-fast-check.sh"] = fastCheckSnap ?? renderEntryFastBindCheck(backbone.wireguardPort);
  files["/etc/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
  const fwSnap = config.adoption?.entryVpnRelayFwScriptSnapshot;
  files["/usr/local/sbin/vpn-relay-fw.sh"] =
    fwSnap !== undefined && fwSnap !== ""
      ? fwSnap
      : renderEntryRelayFirewallScript({
      exitIpv4: config.exitAddresses.ipv4,
      exitIpv6: config.exitAddresses.ipv6,
      ratholeControlPort: backbone.ratholeControlPort,
      wireguardPort: backbone.wireguardPort,
    });
  Object.assign(files, filterSkippedPaths(config, renderEntryProvisionExtras(config, secrets)));
  return { files };
}

export function renderExitRelayFiles(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { skipVisionSidecar?: boolean },
): RelayRenderedBundle {
  const backbone = bb(config);
  const files: Record<string, string> = {};

  if (usesXrayTieredBackbone(config)) {
    Object.assign(files, filterSkippedPaths(config, renderXrayTieredExitFiles(config, secrets)));
    const natSnap = config.adoption?.exitVpnFastNatScriptSnapshot?.trim();
    files["/usr/local/sbin/vpn-fast-nat.sh"] = natSnap ?? renderExitFastNatScript(config);
    files["/root/vpn-subs/synckey"] = `${secrets.subscriptionSyncKey}\n`;
    Object.assign(files, filterSkippedPaths(config, renderExitProvisionExtras(config, secrets, [], opts)));
    return { files };
  }

  const exitRatholeSnap: Record<"v4" | "v6", string | undefined> = {
    v4: config.adoption?.exitRatholeClientV4TomlSnapshot,
    v6: config.adoption?.exitRatholeClientV6TomlSnapshot,
  };
  const exitFastSnap: Record<"v4" | "v6", string | undefined> = {
    v4: config.adoption?.exitFastV4JsonSnapshot,
    v6: config.adoption?.exitFastV6JsonSnapshot,
  };
  for (const stack of ["v4", "v6"] as const) {
    try {
      const ratholeSnap = exitRatholeSnap[stack];
      files[`${RELAY_ETC_DIR}/rathole-client.${stack}.toml`] =
        ratholeSnap !== undefined && ratholeSnap !== ""
          ? ratholeSnap
          : renderRatholeClientToml(config, secrets, backbone, stack);
      const fastSnap = exitFastSnap[stack];
      files[`${RELAY_ETC_DIR}/fast.${stack}.json`] =
        fastSnap !== undefined && fastSnap !== ""
          ? fastSnap
          : renderExitFastJson(config, secrets, backbone, stack);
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
  const natSnap = config.adoption?.exitVpnFastNatScriptSnapshot?.trim();
  files["/usr/local/sbin/vpn-fast-nat.sh"] = natSnap ?? renderExitFastNatScript(config);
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

const REVERT_FAST0_DNS_SNIPPET = `if command -v resolvectl >/dev/null 2>&1 && ip link show fast0 >/dev/null 2>&1; then
  for _j in $(seq 1 10); do
    if resolvectl status fast0 2>/dev/null | grep -Eq 'DNS Servers:|DNS Domain:'; then
      sleep 0.2
      resolvectl revert fast0 2>/dev/null || true
      break
    fi
    sleep 0.5
  done
  resolvectl revert fast0 2>/dev/null || true
fi`;

function renderExitFastNatScript(config: RelayPairConfig): string {
  const wan = config.exitAddresses.wanInterface ?? "eth0";
  return `#!/bin/bash
set -euo pipefail
if ! ip link show fast0 >/dev/null 2>&1; then
  for i in $(seq 1 15); do ip link show fast0 >/dev/null 2>&1 && break; sleep 1; done
fi
if ! ip link show fast0 >/dev/null 2>&1; then exit 0; fi
iptables -C FORWARD -i fast0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i fast0 -j ACCEPT
iptables -C FORWARD -o fast0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -o fast0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -t nat -C POSTROUTING -s 10.67.67.0/24 -o ${wan} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s 10.67.67.0/24 -o ${wan} -j MASQUERADE
iptables -t mangle -C FORWARD -o ${wan} -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null || \\
  iptables -t mangle -A FORWARD -o ${wan} -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
sysctl -w net.ipv4.ip_forward=1
${REVERT_FAST0_DNS_SNIPPET}
`;
}

function renderEntryFastBindCheck(wireguardPort: number): string {
  return `#!/bin/bash
set -euo pipefail
for i in $(seq 1 6); do
  if ss -ulnp | grep -q ":${wireguardPort} "; then
    ${REVERT_FAST0_DNS_SNIPPET.replace(/\n/g, "\n    ")}
    exit 0
  fi
  sleep 1
done
echo "sing-box did not bind UDP :${wireguardPort}" >&2
exit 1
`;
}