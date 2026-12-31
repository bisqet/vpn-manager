import type { RelayRenderContext } from "./relayRenderContext";
import {
  backboneEntryEtc,
  backboneExitEtc,
  backboneStateDir,
  backboneXrayApiServer,
  portOnSide,
  portOnSideOptional,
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
  exitLadderPath: string;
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
  free1Ss2022Port: number | undefined;
  free2VlessTlsPort: number | undefined;
  free5VlessGrpcPort: number | undefined;
  xrayApiPort: number;
  xrayApiInPort: number;
  tier5PortalInPort: number;
  activeProbePort: number;
  tierProbePorts: Partial<Record<1 | 2 | 3 | 4 | 5 | 6 | 7 | 8, number>>;
  ruHubSocksPort: number;
  chainSocksPort: number | undefined;
  chainDialLocalPort: number | undefined;
  chainGwPort: number | undefined;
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
  const tierProbe = (n: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8) =>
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
    exitLadderPath: `${exitEtc}/backbone-ladder.json`,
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
    free1Ss2022Port: portOnSideOptional(ctx, "exit", "bb_free1_ss2022"),
    free2VlessTlsPort: portOnSideOptional(ctx, "exit", "bb_free2_vless_tls"),
    free5VlessGrpcPort: portOnSideOptional(ctx, "exit", "bb_free5_vless_grpc"),
    xrayApiPort: portOnSide(ctx, "entry", "bb_xray_api"),
    xrayApiInPort:
      portOnSideOptional(ctx, "entry", "bb_xray_api_in") ??
      portOnSide(ctx, "entry", "bb_xray_api") + 1,
    tier5PortalInPort:
      portOnSideOptional(ctx, "entry", "bb_tier5_portal_in") ??
      portOnSide(ctx, "entry", "bb_xray_api") + 2,
    activeProbePort: portOnSide(ctx, "entry", "bb_active_probe_socks"),
    tierProbePorts: Object.fromEntries(
      ([1, 2, 3, 4, 5, 6, 7, 8] as const)
        .map((n) => [n, portOnSideOptional(ctx, "entry", `bb_tier_probe_${n}`)] as const)
        .filter(([, port]) => port != null),
    ) as Partial<Record<1 | 2 | 3 | 4 | 5 | 6 | 7 | 8, number>>,
    ruHubSocksPort: portOnSide(ctx, "exit", "bb_ru_hub_socks"),
    chainSocksPort: portOnSideOptional(ctx, "entry", "bb_chain_socks"),
    chainDialLocalPort: portOnSideOptional(ctx, "entry", "bb_chain_dial_local"),
    chainGwPort: portOnSideOptional(ctx, "exit", "bb_chain_gw"),
    xrayApiServer: backboneXrayApiServer(ctx),
    tier5ReverseDomain: tier5InternalDomain(ctx),
    backboneUnit: ctx.entry.systemd.backbone,
    backboneUdpBridgeUnit: ctx.entry.systemd.backboneUdpBridge,
    backboneUdpExitUnit: ctx.exit.systemd.backboneUdpExit,
    backboneWatchdogUnit: ctx.entry.systemd.backboneWatchdog,
    xrayExitUnit: ctx.exit.systemd.backboneXrayExit,
  };
}