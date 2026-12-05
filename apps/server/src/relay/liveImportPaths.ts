import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

export const ENTRY_IMPORT_PATHS = [
  "/etc/vpn-relay/rathole-server.toml",
  "/etc/vpn-relay/fast.json",
  "/etc/vpn-subs/synckey",
  "/etc/nginx/conf.d/vpn-subs.conf",
  "/etc/nginx/conf.d/vpn-manager-subs.conf",
  "/usr/local/bin/vpn-subs-promote",
  "/usr/local/bin/vpn-subs-sync",
  "/etc/systemd/system/vpn-subs-http.service",
  "/etc/systemd/system/vpn-subs-sync.service",
  "/etc/systemd/system/vpn-subs-sync.timer",
  "/usr/local/sbin/vpn-fast-check.sh",
  "/usr/local/sbin/vpn-relay-fw.sh",
  "/usr/local/lib/vpn-subs/server.py",
] as const;

export const EXIT_IMPORT_PATHS = [
  "/etc/vpn-relay/rathole-client.toml",
  "/etc/vpn-relay/rathole-client.v4.toml",
  "/etc/vpn-relay/rathole-client.v6.toml",
  "/etc/vpn-relay/fast.v6.json",
  "/etc/vpn-relay/fast.v4.json",
  "/etc/vpn-relay/backbone.active",
  "/root/vpn-subs/subs-users.json",
  "/root/vpn-subs/synckey",
  "/opt/vpn-manager/test-hy2/config.yaml",
  "/opt/vpn-manager/test-hy2-b/config.yaml",
  "/opt/vpn-manager/test-tuic/config.json",
  "/etc/vpn-relay/ruexit-awg.nft",
  "/usr/local/sbin/vpn-ruexit-fw.sh",
  "/usr/local/sbin/vpn-backbone-watch.sh",
  "/usr/local/sbin/vpn-fast-nat.sh",
  "/etc/systemd/system/vpn-ruexit-fw.service",
] as const;

/** Paths compared in dry-run diff: every file the renderer would manage. */
export function renderedPathLists(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): { entry: string[]; exit: string[] } {
  return {
    entry: Object.keys(renderEntryRelayFiles(config, secrets).files),
    exit: Object.keys(renderExitRelayFiles(config, secrets).files),
  };
}