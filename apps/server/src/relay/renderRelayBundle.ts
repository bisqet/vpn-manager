import { RELAY_ETC_DIR } from "./defaults";
import { renderEntryProvisionExtras, renderExitProvisionExtras } from "./provisionTemplates";
import { renderBackboneWatchShell } from "./backboneWatch";
import { renderEntryRelayFirewallScript } from "./entryRelayFirewall";
import { renderRatholeClientToml, renderRatholeServerToml, validateRatholeServicePorts } from "./ratholeToml";
import { renderEntryFastJson, renderExitFastJson, type EntryRoutingLists } from "./singboxFast";
import type { RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";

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
  entryLists: EntryRoutingLists = { domainSuffixes: [], geoipCidrs: [] },
): RelayRenderedBundle {
  const backbone = bb(config);
  const reserved = config.reserved?.entryReservedTcp ?? [80, 443];
  validateRatholeServicePorts(config.ratholeServices ?? [], reserved);

  const files: Record<string, string> = {};
  files[`${RELAY_ETC_DIR}/rathole-server.toml`] = renderRatholeServerToml(config, secrets, backbone);
  files[`${RELAY_ETC_DIR}/fast.json`] = renderEntryFastJson(config, secrets, backbone, entryLists);
  files["/usr/local/sbin/vpn-relay-fw.sh"] = renderEntryRelayFirewallScript({
    exitIpv4: config.exitAddresses.ipv4,
    exitIpv6: config.exitAddresses.ipv6,
    ratholeControlPort: backbone.ratholeControlPort,
    wireguardPort: backbone.wireguardPort,
  });
  files["/usr/local/sbin/vpn-fast-check.sh"] = renderEntryFastBindCheck(backbone.wireguardPort);
  Object.assign(files, renderEntryProvisionExtras(config, secrets));
  return { files };
}

export function renderExitRelayFiles(config: RelayPairConfig, secrets: RelayPairSecrets): RelayRenderedBundle {
  const backbone = bb(config);
  const files: Record<string, string> = {};

  for (const stack of ["v4", "v6"] as const) {
    try {
      files[`${RELAY_ETC_DIR}/rathole-client.${stack}.toml`] = renderRatholeClientToml(
        config,
        secrets,
        backbone,
        stack,
      );
      files[`${RELAY_ETC_DIR}/fast.${stack}.json`] = renderExitFastJson(config, secrets, backbone, stack);
    } catch {
      if (stack === "v6" && !config.entryAddresses.ipv6) continue;
      throw new Error(`render failed for stack ${stack}`);
    }
  }

  files["/usr/local/sbin/vpn-backbone-watch.sh"] = renderBackboneWatchShell({
    entryIpv4: config.entryAddresses.ipv4,
    entryIpv6: config.entryAddresses.ipv6,
    controlPort: backbone.ratholeControlPort,
  });
  files["/usr/local/sbin/vpn-fast-nat.sh"] = renderExitFastNatScript(config);
  Object.assign(files, renderExitProvisionExtras(config, secrets));
  return { files };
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

function renderExitFastNatScript(config: RelayPairConfig): string {
  const wan = config.exitAddresses.wanInterface ?? "eth0";
  return `#!/bin/bash
set -euo pipefail
for i in $(seq 1 15); do ip link show fast0 >/dev/null 2>&1 && break; sleep 1; done
iptables -C FORWARD -i fast0 -j ACCEPT 2>/dev/null || iptables -A FORWARD -i fast0 -j ACCEPT
iptables -C FORWARD -o fast0 -m state --state RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -A FORWARD -o fast0 -m state --state RELATED,ESTABLISHED -j ACCEPT
iptables -t nat -C POSTROUTING -s 10.67.67.0/24 -o ${wan} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s 10.67.67.0/24 -o ${wan} -j MASQUERADE
sysctl -w net.ipv4.ip_forward=1
`;
}

function renderEntryFastBindCheck(wireguardPort: number): string {
  return `#!/bin/bash
set -euo pipefail
for i in $(seq 1 6); do
  ss -ulnp | grep -q ":${wireguardPort} " && exit 0
  sleep 1
done
echo "sing-box did not bind UDP :${wireguardPort}" >&2
exit 1
`;
}