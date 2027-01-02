import type { Database } from "bun:sqlite";
import { allocatePortsForPair } from "./portAllocator";
import {
  backboneLinkKey,
  backboneNamespace,
  pairNamespace,
  pairRoleNamespace,
  resolveIsolatedPaths,
  type IsolatedPaths,
  type RelaySide,
} from "./isolation";
import type { PairAllocatedPortRef, PairAllocatedPorts, RelayPairConfig, RatholeServiceDef } from "./types";
import { DEFAULT_RATHOLE_SERVICES, RELAY_ETC_DIR } from "./defaults";
import { sni443AllocationPurposeKey, SNI443_SINGBOX_ALTERNATE_PROTOCOLS } from "./sni443/sni443ListenPorts";
import { SNI443_ALL_TCP_PROTOCOLS } from "./sni443/constants";
import {
  BACKBONE_ACTIVE_PROBE_PORT,
  BACKBONE_TIER5_REVERSE_DOMAIN,
  BACKBONE_TIER_PROBE_BASE_PORT,
  BACKBONE_UDP_HY2_LISTEN_PORT,
  BACKBONE_UDP_TUIC_LISTEN_PORT,
  BACKBONE_API_PORT,
  RU_HUB_SOCKS_PORT,
  TIER1_REALITY_PORT,
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
  UDP_BRIDGE_HY2_SOCKS_PORT,
  UDP_BRIDGE_TUIC_SOCKS_PORT,
} from "./xrayTieredBackbone/constants";

/** Derived layout for one relay pair apply/render (isolated paths + allocated ports). */
export type RelayRenderContext = {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  shareBackbone: boolean;
  bbNs: string;
  pairNs: string;
  allocatedPorts: PairAllocatedPorts;
  entry: IsolatedPaths;
  exit: IsolatedPaths;
  /** Allocated public :443 SNI per TCP protocol when {@link RelayPairConfig.sni443} is enabled. */
  sni443ByPurpose?: Partial<Record<"vision" | "yahoo" | "xreality" | "selfsteal", string>>;
};

function portRef(
  purpose: string,
  port: number,
  protocol: PairAllocatedPortRef["protocol"] = "tcp",
  bindScope: PairAllocatedPortRef["bindScope"] = "public",
): PairAllocatedPortRef {
  return { purpose, port, protocol, bindScope };
}

/** Pre-isolation render context: legacy paths, unit names, and backbone ports (tests / dry-run without allocation). */
export function buildLegacyRelayRenderContext(config: RelayPairConfig): RelayRenderContext {
  const shareBackbone = config.shareBackbone ?? true;
  const entryProfileId = 0;
  const exitProfileId = 0;
  const pairId = 1;
  const bbNs = backboneNamespace({ pairId, entryProfileId, exitProfileId, shareBackbone });
  const legacySystemd = {
    entryRelay: "vpn-relay.service",
    exitRelay: "vpn-relay.service",
    entryFast: "vpn-fast.service",
    exitFast: "vpn-fast.service",
    backbone: "vpn-backbone.service",
    backboneUdpBridge: "vpn-backbone-udp-bridge.service",
    backboneUdpExit: "vpn-backbone-udp-exit.service",
    backboneWatchdog: "vpn-backbone-watchdog.service",
    backboneWatch: "vpn-backbone-watch.service",
    backboneWatchTimer: "vpn-backbone-watch.timer",
    entrySubsHttp: "vpn-subs-http.service",
    entrySubsSync: "vpn-subs-sync.service",
    entrySubsSyncTimer: "vpn-subs-sync.timer",
    entryRelayFw: "vpn-relay-fw.service",
    exitRuexitFw: "vpn-ruexit-fw.service",
    sidecarHy2: "test-hy2.service",
    sidecarHy2b: "test-hy2-b.service",
    sidecarTuic: "test-tuic.service",
    sidecarVision: "test-vless-vision.service",
    sidecarSelfsteal: "test-selfsteal-caddy.service",
    sidecarXrayExit: "test-xray-exit.service",
    backboneXrayExit: "vpn-backbone-xray-exit.service",
  } satisfies IsolatedPaths["systemd"];

  const legacyEtc: IsolatedPaths = {
    configDir: RELAY_ETC_DIR,
    backboneConfigDir: RELAY_ETC_DIR,
    backboneStateDir: "/var/lib/vpn-backbone",
    exitSidecarsDir: "/opt/vpn-manager/sidecars",
    subscriptionsDir: "/var/lib/vpn-subs",
    nginxSubsSnippet: "/etc/nginx/snippets/vpn-subs.conf",
    subsUrlPath: "/sub/",
    nginxCdnSnippet: "/etc/nginx/snippets/vpn-manager-cdn.conf",
    cdnUrlPath: "/cdn",
    nginxBackboneTier2Conf: `${RELAY_ETC_DIR}/tier2-nginx.conf`,
    backboneTier2UrlPath: "/bb-t2",
    backboneTier6WsPath: "/bb-cdn",
    backboneTier5InternalDomain: BACKBONE_TIER5_REVERSE_DOMAIN,
    iptablesChain: "VPNMGR_IN",
    ufwCommentTag: "vpn-manager",
    systemd: legacySystemd,
  };

  const tierProbes = ([1, 2, 3, 4, 5, 6, 7, 8] as const).reduce(
    (acc, n) => {
      acc[`bb_tier_probe_${n}`] = portRef(
        `bb_tier_probe_${n}`,
        BACKBONE_TIER_PROBE_BASE_PORT + n - 1,
        "tcp",
        "loopback",
      );
      return acc;
    },
    {} as Record<string, PairAllocatedPortRef>,
  );

  const allocatedPorts: PairAllocatedPorts = {
    backboneLinkKey: backboneLinkKey(entryProfileId, exitProfileId),
    shareBackbone,
    entry: {
      ...tierProbes,
      bb_tier3_hy2_socks: portRef("bb_tier3_hy2_socks", UDP_BRIDGE_HY2_SOCKS_PORT, "tcp", "loopback"),
      bb_tier4_tuic_socks: portRef("bb_tier4_tuic_socks", UDP_BRIDGE_TUIC_SOCKS_PORT, "tcp", "loopback"),
      bb_tier5_reverse: portRef("bb_tier5_reverse", TIER1_REALITY_PORT, "tcp", "public"),
      bb_xray_api: portRef("bb_xray_api", BACKBONE_API_PORT, "tcp", "loopback"),
      bb_active_probe_socks: portRef("bb_active_probe_socks", BACKBONE_ACTIVE_PROBE_PORT, "tcp", "loopback"),
    },
    exit: {
      bb_tier1_reality: portRef("bb_tier1_reality", TIER1_REALITY_PORT, "tcp", "public"),
      bb_tier2_xhttp_tls: portRef("bb_tier2_xhttp_tls", TIER2_XHTTP_TLS_PORT, "tcp", "public"),
      bb_tier2_xhttp_internal: portRef("bb_tier2_xhttp_internal", TIER2_XHTTP_INTERNAL_PORT, "tcp", "loopback"),
      bb_tier3_hy2: portRef("bb_tier3_hy2", BACKBONE_UDP_HY2_LISTEN_PORT, "udp", "public"),
      bb_tier4_tuic: portRef("bb_tier4_tuic", BACKBONE_UDP_TUIC_LISTEN_PORT, "udp", "public"),
      bb_tier6_cdn: portRef("bb_tier6_cdn", 28_000, "tcp", "loopback"),
      bb_free1_ss2022: portRef("bb_free1_ss2022", 23_800, "tcp", "public"),
      bb_free2_vless_tls: portRef("bb_free2_vless_tls", 23_900, "tcp", "public"),
      bb_free5_vless_grpc: portRef("bb_free5_vless_grpc", 24_300, "tcp", "public"),
      bb_ru_hub_socks: portRef("bb_ru_hub_socks", RU_HUB_SOCKS_PORT, "tcp", "loopback"),
    },
  };

  return {
    pairId,
    entryProfileId,
    exitProfileId,
    shareBackbone,
    bbNs,
    pairNs: pairNamespace(pairId),
    allocatedPorts,
    entry: legacyEtc,
    exit: legacyEtc,
  };
}

export type RelayRenderPairIds = {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
};

/** Resolve render context: explicit ctx, allocated pair plan, or legacy defaults. */
export function resolveRelayRenderContext(
  config: RelayPairConfig,
  ctx?: RelayRenderContext,
  ids?: Partial<RelayRenderPairIds>,
): RelayRenderContext {
  if (ctx) return ctx;
  if (config.allocatedPorts) {
    const pairId = ids?.pairId ?? 1;
    const entryProfileId = ids?.entryProfileId ?? 0;
    const exitProfileId = ids?.exitProfileId ?? 0;
    return buildRelayRenderContext({ pairId, entryProfileId, exitProfileId, config });
  }
  return buildLegacyRelayRenderContext(config);
}

export function buildRelayRenderContext(args: {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
}): RelayRenderContext {
  const shareBackbone = args.config.shareBackbone ?? true;
  const allocated = args.config.allocatedPorts;
  if (!allocated) {
    throw new Error(`relay pair ${args.pairId}: allocatedPorts missing — run port allocation before render`);
  }
  const bbNs = backboneNamespace({
    pairId: args.pairId,
    entryProfileId: args.entryProfileId,
    exitProfileId: args.exitProfileId,
    shareBackbone,
  });
  return {
    pairId: args.pairId,
    entryProfileId: args.entryProfileId,
    exitProfileId: args.exitProfileId,
    shareBackbone,
    bbNs,
    pairNs: pairNamespace(args.pairId),
    allocatedPorts: allocated,
    entry: resolveIsolatedPaths(args.pairId, "entry", bbNs),
    exit: resolveIsolatedPaths(args.pairId, "exit", bbNs),
  };
}

export function portOnSide(
  ctx: RelayRenderContext,
  side: RelaySide,
  purpose: string,
): number {
  const port = portOnSideOptional(ctx, side, purpose);
  if (port == null) {
    throw new Error(`allocated port missing: ${side}.${purpose} (pair ${ctx.pairId})`);
  }
  return port;
}

export function portOnSideOptional(
  ctx: RelayRenderContext,
  side: RelaySide,
  purpose: string,
): number | undefined {
  const bucket = side === "entry" ? ctx.allocatedPorts.entry : ctx.allocatedPorts.exit;
  return bucket[purpose]?.port;
}

export const STATS_PURPOSE_MAP = {
  hy2: "stats_hy2",
  hy2b: "stats_hy2b",
  xrayExit: "stats_xrayExit",
  singboxTuic: "stats_singboxTuic",
  singboxVision: "stats_singboxVision",
  singboxEntryFast: "stats_singboxEntryFast",
  singboxTuicV2ray: "stats_singboxTuicV2ray",
  singboxVisionV2ray: "stats_singboxVisionV2ray",
  singboxEntryFastV2ray: "stats_singboxEntryFastV2ray",
} as const;

export type RelayStatsPortKey = keyof typeof STATS_PURPOSE_MAP;

export function statsPort(ctx: RelayRenderContext, key: RelayStatsPortKey): number {
  const purpose = STATS_PURPOSE_MAP[key];
  return portOnSide(ctx, "exit", purpose);
}

export function backboneEntryEtc(ctx: RelayRenderContext): string {
  return ctx.entry.backboneConfigDir;
}

export function backboneExitEtc(ctx: RelayRenderContext): string {
  return ctx.exit.backboneConfigDir;
}

export function backboneStateDir(ctx: RelayRenderContext): string {
  return ctx.entry.backboneStateDir;
}

export function backboneStatePath(ctx: RelayRenderContext): string {
  return `${backboneStateDir(ctx)}/state.json`;
}

export function backboneEventsPath(ctx: RelayRenderContext): string {
  return `${backboneStateDir(ctx)}/events.jsonl`;
}

export function entryPairEtc(ctx: RelayRenderContext): string {
  return ctx.entry.configDir;
}

export function exitPairEtc(ctx: RelayRenderContext): string {
  return ctx.exit.configDir;
}

export function pairFwScriptPath(ctx: RelayRenderContext, side: RelaySide): string {
  return `/usr/local/sbin/vpn-relay-fw-${pairRoleNamespace(ctx.pairId, side)}.sh`;
}

export function exitRuexitFwScriptPath(ctx: RelayRenderContext): string {
  return `/usr/local/sbin/vpn-ruexit-fw-${pairRoleNamespace(ctx.pairId, "exit")}.sh`;
}

export function exitRuexitNftPath(ctx: RelayRenderContext): string {
  return `${exitPairEtc(ctx)}/ruexit-awg.nft`;
}

export function sidecarInstallScriptPath(ctx: RelayRenderContext): string {
  return `/usr/local/sbin/vpn-relay-install-sidecars-${ctx.pairNs}.sh`;
}

export function sidecarReloadScriptPath(ctx: RelayRenderContext): string {
  return `/usr/local/sbin/vpn-relay-reload-sidecars-${ctx.pairNs}.sh`;
}

/** Ephemeral sequential reload driver (not part of desired-state bundle). */
export function sequentialSidecarReloadRuntimeScriptPath(ctx: RelayRenderContext): string {
  return `/run/vpn-manager/${ctx.pairNs}-sidecar-reload-seq.sh`;
}

export function tier2CertScriptPath(ctx: RelayRenderContext): string {
  return `/usr/local/sbin/vpn-backbone-tier2-cert-${ctx.bbNs}.sh`;
}

export function subsSyncKeyPath(ctx: RelayRenderContext): string {
  return `${ctx.entry.subscriptionsDir}/synckey`;
}

export function subsSyncScriptPath(ctx?: RelayRenderContext): string {
  return ctx ? `/usr/local/bin/vpn-subs-sync-${ctx.pairNs}` : "/usr/local/bin/vpn-subs-sync";
}

export function subsPromoteScriptPath(ctx?: RelayRenderContext): string {
  return ctx ? `/usr/local/bin/vpn-subs-promote-${ctx.pairNs}` : "/usr/local/bin/vpn-subs-promote";
}

/** Entry-side rathole bind port used to reach the exit subscription bundle HTTP server. */
export function subsBundleTunnelPort(ctx: RelayRenderContext): number {
  return portOnSide(ctx, "entry", "subs");
}

export function exitSubsSyncKeyPath(ctx: RelayRenderContext): string {
  return `/root/vpn-subs/${ctx.pairNs}/synckey`;
}

/** Map allocated client ports into rathole service table for renderers. */
export function ratholeServicesFromAllocation(
  ctx: RelayRenderContext,
  base: RatholeServiceDef[] = DEFAULT_RATHOLE_SERVICES,
): RatholeServiceDef[] {
  return base.map((svc) => {
    const purpose = svc.name;
    const entryRef = ctx.allocatedPorts.entry[purpose];
    const exitRef = ctx.allocatedPorts.exit[purpose];
    if (!entryRef || !exitRef) {
      if (svc.name === "yahoo" || svc.name === "yahoo_slitok") return svc;
      if (svc.name === "subs" && entryRef && !exitRef) {
        return {
          ...svc,
          entryBindPort: entryRef.port,
          exitLocalPort: entryRef.port,
          entryBindHost: "127.0.0.1",
          exitLocalHost: svc.exitLocalHost,
        };
      }
      throw new Error(`rathole sync: missing ports for ${purpose}`);
    }
    const entryBindHost =
      purpose === "subs" ? "127.0.0.1" : svc.entryBindHost;
    const exitLocalHost =
      purpose === "subs" ? svc.exitLocalHost : svc.exitLocalHost;
    return {
      ...svc,
      entryBindPort: entryRef.port,
      exitLocalPort: exitRef.port,
      entryBindHost,
      exitLocalHost,
    };
  });
}

function ratholeServicesWithSni443Alternates(
  ctx: RelayRenderContext,
  base: RatholeServiceDef[],
): RatholeServiceDef[] {
  const services = ratholeServicesFromAllocation(ctx, base);
  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    const key = `${purpose}_sni443`;
    const entryRef = ctx.allocatedPorts.entry[key];
    const exitRef = ctx.allocatedPorts.exit[key];
    if (!entryRef || !exitRef) continue;
    services.push({
      name: key,
      protocol: "tcp",
      entryBindHost: "127.0.0.1",
      entryBindPort: entryRef.port,
      exitLocalHost: "127.0.0.1",
      exitLocalPort: exitRef.port,
    });
  }
  return services;
}

export function configWithSyncedRatholePorts(
  ctx: RelayRenderContext,
  config: RelayPairConfig,
): RelayPairConfig {
  const services = ratholeServicesWithSni443Alternates(
    ctx,
    config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES,
  );
  return { ...config, ratholeServices: services };
}

export function tier5InternalDomain(ctx: RelayRenderContext): string {
  return ctx.entry.backboneTier5InternalDomain;
}

export function backboneXrayApiServer(ctx: RelayRenderContext): string {
  const port = portOnSide(ctx, "entry", "bb_xray_api");
  return `127.0.0.1:${port}`;
}

export function prepareConfigForRender(
  db: Database,
  args: {
    pairId: number;
    entryProfileId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    yahooEnabled?: boolean;
    yahooSlitokEnabled?: boolean;
    cdnFallbackEnabled?: boolean;
  },
): { config: RelayPairConfig; ctx: RelayRenderContext } {
  const shareBackbone = args.config.shareBackbone ?? true;
  let allocated = args.config.allocatedPorts;
  if (!allocated) {
    allocated = allocatePortsForPair(db, {
      pairId: args.pairId,
      entryProfileId: args.entryProfileId,
      exitProfileId: args.exitProfileId,
      shareBackbone,
      yahooEnabled: args.yahooEnabled,
      yahooSlitokEnabled: args.yahooSlitokEnabled,
      cdnFallbackEnabled: args.cdnFallbackEnabled,
    });
  }
  const config: RelayPairConfig = {
    ...args.config,
    shareBackbone,
    allocatedPorts: {
      ...allocated,
      backboneLinkKey: backboneLinkKey(args.entryProfileId, args.exitProfileId),
      shareBackbone,
    },
  };
  const ctx = buildRelayRenderContext({
    pairId: args.pairId,
    entryProfileId: args.entryProfileId,
    exitProfileId: args.exitProfileId,
    config,
  });
  return { config: configWithSyncedRatholePorts(ctx, config), ctx };
}