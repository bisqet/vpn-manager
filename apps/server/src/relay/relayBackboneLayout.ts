import type { RelayRenderContext } from "./relayRenderContext";
import {
  backboneEntryEtc,
  backboneExitEtc,
  backboneStateDir,
  backboneXrayApiServer,
  portOnSide,
  tier5InternalDomain,
} from "./relayRenderContext";

/** Path and port layout for xray-tiered backbone (per pair / backbone namespace). */
export type BackboneLayout = {
  entryEtc: string;
  exitEtc: string;
  stateDir: string;
  xrayConfigPath: string;
  xrayExitConfigPath: string;
  xrayActiveRoutingPath: string;
  udpBridgePath: string;
  udpExitPath: string;
  ladderPath: string;
  activeTierPath: string;
  tier2StatePath: string;
  tier2NginxConfPath: string;
  tier1RealityPort: number;
  tier2XhttpTlsPort: number;
  tier2XhttpInternalPort: number;
  tier3Hy2Port: number;
  tier3Hy2SocksPort: number;
  tier4TuicPort: number;
  tier4TuicSocksPort: number;
  tier5ReversePort: number;
  tier6CdnPort: number;
  xrayApiPort: number;
  activeProbePort: number;
  tierProbePorts: Record<1 | 2 | 3 | 4 | 5, number>;
  ruHubSocksPort: number;
  xrayApiServer: string;
  tier5ReverseDomain: string;
  backboneUnit: string;
  backboneUdpBridgeUnit: string;
  backboneUdpExitUnit: string;
  backboneWatchdogUnit: string;
  xrayExitUnit: string;
};

export function backboneLayout(ctx: RelayRenderContext): BackboneLayout {
  const entryEtc = backboneEntryEtc(ctx);
  const exitEtc = backboneExitEtc(ctx);
  const tierProbe = (n: 1 | 2 | 3 | 4 | 5) =>
    portOnSide(ctx, "entry", `bb_tier_probe_${n}`) as number;
  return {
    entryEtc,
    exitEtc,
    stateDir: backboneStateDir(ctx),
    xrayConfigPath: `${entryEtc}/backbone.json`,
    xrayExitConfigPath: `${exitEtc}/backbone.json`,
    xrayActiveRoutingPath: `${entryEtc}/backbone-active-routing.json`,
    udpBridgePath: `${entryEtc}/backbone-udp-bridge.json`,
    udpExitPath: `${exitEtc}/backbone-udp-exit.json`,
    ladderPath: `${entryEtc}/backbone-ladder.json`,
    activeTierPath: `${entryEtc}/backbone.active-tier`,
    tier2StatePath: `${entryEtc}/tier2-provisioned.json`,
    tier2NginxConfPath: ctx.exit.nginxBackboneTier2Conf,
    tier1RealityPort: portOnSide(ctx, "exit", "bb_tier1_reality"),
    tier2XhttpTlsPort: portOnSide(ctx, "exit", "bb_tier2_xhttp_tls"),
    tier2XhttpInternalPort: portOnSide(ctx, "exit", "bb_tier2_xhttp_internal"),
    tier3Hy2Port: portOnSide(ctx, "exit", "bb_tier3_hy2"),
    tier3Hy2SocksPort: portOnSide(ctx, "entry", "bb_tier3_hy2_socks"),
    tier4TuicPort: portOnSide(ctx, "exit", "bb_tier4_tuic"),
    tier4TuicSocksPort: portOnSide(ctx, "entry", "bb_tier4_tuic_socks"),
    tier5ReversePort: portOnSide(ctx, "entry", "bb_tier5_reverse"),
    tier6CdnPort: portOnSide(ctx, "exit", "bb_tier6_cdn"),
    xrayApiPort: portOnSide(ctx, "entry", "bb_xray_api"),
    activeProbePort: portOnSide(ctx, "entry", "bb_active_probe_socks"),
    tierProbePorts: {
      1: tierProbe(1),
      2: tierProbe(2),
      3: tierProbe(3),
      4: tierProbe(4),
      5: tierProbe(5),
    },
    ruHubSocksPort: portOnSide(ctx, "exit", "bb_ru_hub_socks"),
    xrayApiServer: backboneXrayApiServer(ctx),
    tier5ReverseDomain: tier5InternalDomain(ctx),
    backboneUnit: ctx.entry.systemd.backbone,
    backboneUdpBridgeUnit: ctx.entry.systemd.backboneUdpBridge,
    backboneUdpExitUnit: ctx.exit.systemd.backboneUdpExit,
    backboneWatchdogUnit: ctx.entry.systemd.backboneWatchdog,
    xrayExitUnit: ctx.exit.systemd.sidecarXrayExit,
  };
}