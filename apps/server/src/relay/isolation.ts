import type { Database } from "bun:sqlite";

export type RelaySide = "entry" | "exit";

export function pairNamespace(pairId: number): string {
  return `p${pairId}`;
}

export function pairRoleNamespace(pairId: number, side: RelaySide): string {
  return `${pairNamespace(pairId)}-${side}`;
}

export function backboneLinkKey(entryProfileId: number, exitProfileId: number): string {
  return `bb-${entryProfileId}-${exitProfileId}`;
}

export function backboneNamespace(args: {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  shareBackbone: boolean;
}): string {
  if (args.shareBackbone) {
    return backboneLinkKey(args.entryProfileId, args.exitProfileId);
  }
  return pairNamespace(args.pairId);
}

export type IsolatedPaths = {
  configDir: string;
  backboneConfigDir: string;
  backboneStateDir: string;
  exitSidecarsDir: string;
  subscriptionsDir: string;
  nginxSubsSnippet: string;
  subsUrlPath: string;
  nginxCdnSnippet: string;
  cdnUrlPath: string;
  nginxBackboneTier2Conf: string;
  backboneTier2UrlPath: string;
  backboneTier6WsPath: string;
  backboneTier5InternalDomain: string;
  iptablesChain: string;
  ufwCommentTag: string;
  systemd: {
    entryRelay: string;
    exitRelay: string;
    entryFast: string;
    exitFast: string;
    backbone: string;
    backboneUdpBridge: string;
    backboneUdpExit: string;
    backboneWatchdog: string;
    backboneWatch: string;
    backboneWatchTimer: string;
    entrySubsHttp: string;
    entrySubsSync: string;
    entrySubsSyncTimer: string;
    entryRelayFw: string;
    exitRuexitFw: string;
    sidecarHy2: string;
    sidecarHy2b: string;
    sidecarTuic: string;
    sidecarVision: string;
    sidecarSelfsteal: string;
    sidecarXrayExit: string;
    backboneXrayExit: string;
    entrySidecarHy2: string;
    entrySidecarHy2b: string;
    entrySidecarTuic: string;
    entrySidecarVision: string;
    entrySidecarXray: string;
    entrySidecarSelfsteal: string;
    exitChainGw: string;
  };
};

/** Deterministic per-pair / per-backbone filesystem, nginx, firewall, and unit names. */
export function resolveIsolatedPaths(
  pairId: number,
  side: RelaySide,
  bbNs: string,
): IsolatedPaths {
  const pairNs = pairNamespace(pairId);
  const roleNs = pairRoleNamespace(pairId, side);
  const pairChain = `VPNMGR_${pairNs.toUpperCase()}_IN`;
  const bbChain = `VPNMGR_${bbNs.toUpperCase().replaceAll("-", "_")}_IN`;
  return {
    configDir: `/etc/vpn-relay/${roleNs}`,
    backboneConfigDir: `/etc/vpn-relay/${bbNs}-${side}`,
    backboneStateDir: `/var/lib/vpn-backbone/${bbNs}-entry`,
    exitSidecarsDir: `/opt/vpn-manager/sidecars/${pairNs}`,
    subscriptionsDir: `/var/lib/vpn-subs/${pairNs}`,
    nginxSubsSnippet: `/etc/nginx/snippets/vpn-subs-${pairNs}.conf`,
    subsUrlPath: `/sub/${pairNs}/`,
    nginxCdnSnippet: `/etc/nginx/snippets/vpn-manager-cdn-${pairNs}.conf`,
    cdnUrlPath: `/cdn-${pairNs}`,
    nginxBackboneTier2Conf: `/etc/nginx/conf.d/vpn-manager-t2-${bbNs}.conf`,
    backboneTier2UrlPath: `/bb-t2-${bbNs}`,
    backboneTier6WsPath: `/bb-cdn-${bbNs}`,
    backboneTier5InternalDomain: `vpn-backbone-tier5-${bbNs}.internal`,
    iptablesChain: side === "entry" ? pairChain : bbChain,
    ufwCommentTag: `vpn-manager-${roleNs}`,
    systemd: {
      entryRelay: `vpn-relay-${roleNs}.service`,
      exitRelay: `vpn-relay-${pairRoleNamespace(pairId, "exit")}.service`,
      entryFast: `vpn-fast-${pairRoleNamespace(pairId, "entry")}.service`,
      exitFast: `vpn-fast-${pairRoleNamespace(pairId, "exit")}.service`,
      backbone: `vpn-backbone-${bbNs}.service`,
      backboneUdpBridge: `vpn-backbone-udp-bridge-${bbNs}.service`,
      backboneUdpExit: `vpn-backbone-udp-exit-${bbNs}.service`,
      backboneWatchdog: `vpn-backbone-watchdog-${bbNs}.service`,
      backboneWatch: `vpn-backbone-watch-${bbNs}.service`,
      backboneWatchTimer: `vpn-backbone-watch-${bbNs}.timer`,
      entrySubsHttp: `vpn-subs-http-${pairNs}.service`,
      entrySubsSync: `vpn-subs-sync-${pairNs}.service`,
      entrySubsSyncTimer: `vpn-subs-sync-${pairNs}.timer`,
      entryRelayFw: `vpn-relay-fw-${pairRoleNamespace(pairId, "entry")}.service`,
      exitRuexitFw: `vpn-ruexit-fw-${pairRoleNamespace(pairId, "exit")}.service`,
      sidecarHy2: `test-hy2-${pairNs}.service`,
      sidecarHy2b: `test-hy2-b-${pairNs}.service`,
      sidecarTuic: `test-tuic-${pairNs}.service`,
      sidecarVision: `test-vless-vision-${pairNs}.service`,
      sidecarSelfsteal: `test-selfsteal-caddy-${pairNs}.service`,
      sidecarXrayExit: `test-xray-exit-${pairNs}.service`,
      backboneXrayExit: `vpn-backbone-xray-exit-${bbNs}.service`,
      entrySidecarHy2: `entry-hy2-${pairNs}.service`,
      entrySidecarHy2b: `entry-hy2-b-${pairNs}.service`,
      entrySidecarTuic: `entry-tuic-${pairNs}.service`,
      entrySidecarVision: `entry-vless-vision-${pairNs}.service`,
      entrySidecarXray: `entry-xray-${pairNs}.service`,
      entrySidecarSelfsteal: `entry-selfsteal-caddy-${pairNs}.service`,
      exitChainGw: `exit-chain-gw-${pairNs}.service`,
    },
  };
}

/** Pairs (and implicitly chains) still using the same entry→exit backbone link. */
export function countChainsUsingBackboneLink(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
  excludePairId?: number,
): number {
  const row = db
    .query<{ c: number }, [number, number, number | null]>(
      `SELECT COUNT(*) AS c FROM relay_pairs
       WHERE entry_profile_id = ? AND exit_profile_id = ?
         AND (? IS NULL OR id <> ?)`,
    )
    .get(entryProfileId, exitProfileId, excludePairId ?? null, excludePairId ?? null);
  return row?.c ?? 0;
}

function pairUsesSharedBackbone(configJson: string): boolean {
  try {
    const parsed = JSON.parse(configJson) as { shareBackbone?: boolean };
    return parsed.shareBackbone !== false;
  } catch {
    return true;
  }
}

/**
 * Other relay pairs on the same entry→exit link that still share the `bb-<entry>-<exit>` namespace
 * (shareBackbone enabled, not removed).
 */
export function countActiveSharedBackbonePeers(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
  excludePairId: number,
): number {
  const rows = db
    .query<{ id: number; config_json: string }, [number, number, number]>(
      `SELECT id, config_json FROM relay_pairs
       WHERE entry_profile_id = ? AND exit_profile_id = ? AND id <> ?
         AND apply_status <> 'removed'`,
    )
    .all(entryProfileId, exitProfileId, excludePairId);
  let peers = 0;
  for (const row of rows) {
    if (pairUsesSharedBackbone(row.config_json)) peers += 1;
  }
  return peers;
}

/** Whether backbone units/paths for this link may be torn down (last shared peer or dedicated backbone). */
export function shouldTearDownSharedBackboneResources(
  db: Database,
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
  shareBackbone: boolean,
): boolean {
  if (!shareBackbone) return true;
  if (countActiveSharedBackbonePeers(db, entryProfileId, exitProfileId, pairId) > 0) {
    return false;
  }
  const allocPeers =
    db
      .query<{ c: number }, [number, number, number]>(
        `SELECT COUNT(DISTINCT relay_pair_id) AS c FROM host_port_allocations
         WHERE relay_pair_id IS NOT NULL AND relay_pair_id <> ?
           AND vpn_profile_id IN (?, ?)`,
      )
      .get(pairId, entryProfileId, exitProfileId)?.c ?? 0;
  return allocPeers === 0;
}