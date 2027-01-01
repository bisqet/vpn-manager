import { xhttpExtra } from "../cdnFallback/render";
import { activeCdnFallback, type CdnFallbackEndpoint } from "../cdnFallback/schema";
import { DEFAULT_TCP_REALITY_SNI } from "../relaySidecarAuth";
import type { RatholeServiceDef, RelayPairConfig, RelayPairSecrets } from "../types";
import {
  TIER5_REVERSE_BRIDGE_INBOUND_TAG,
  TIER5_REVERSE_DIAL_OUTBOUND_TAGS,
  TIER5_REVERSE_PORTAL_OUTBOUND_TAG,
  TIER5_REVERSE_WORKER_COUNT,
  tier5ReverseDialOutboundTag,
} from "./constants";
import type { RelayRenderContext } from "../relayRenderContext";
import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import { isTieredIsolatedPair } from "../isolatedRelay";
import { backboneLayout } from "../relayBackboneLayout";
import { buildBackboneLadderForMode, buildDefaultBackboneLadder, serializeBackboneLadder } from "./ladder";
import { entryForwardInboundTags, entryForwardInbounds, exitForwardDispatcherInbound } from "./renderForwards";
import type { Tier2TlsPlan } from "./tier2Domain";
import { defaultSslipDomainForExit } from "./tier2Domain";
import type { BackboneTierId } from "./tiers";
import { probeInboundTag, probeRuleTag, probeableBackboneTiers, tierProbeNumber } from "./tiers";
import { tier5ReverseTcpSockopt, withTcpSockopt, withTier5ReverseTcpSockopt } from "./tcpSockopt";
import {
  backboneSs2022PasswordFromSyncKey,
  backboneTier6CdnVlessUuid,
  backboneRuExitVlessUuidFromSyncKey,
  backboneVlessUuidFromSyncKey,
} from "./vlessUuid";
import { mergeXrayOnChainObservabilityLog } from "../../observability/onChainLogConfig";
import {
  entryForwardInboundTagsForPlan,
  ratholeServicesForEntryForwards,
  chainGatewayUuidFromSyncKey,
  type EntryTerminationPlan,
} from "../relayEntryTermination";

type Json = Record<string, unknown>;

const REALITY_BACKBONE_TAG = "relay-backbone-reality";
const FREE_VLESS_GRPC_SERVICE = "vpnmgr-backbone-grpc";

type BackboneRenderOpts = {
  tier2?: Tier2TlsPlan | null;
  freeTls?: Tier2TlsPlan | null;
  activeTier?: BackboneTierId;
  effectiveBackboneMode?: EffectiveBackboneNetworkMode;
  freeTlsTiersEnabled?: boolean;
  terminationPlan?: EntryTerminationPlan;
};

function resolveBackboneLadder(
  config: RelayPairConfig,
  opts: {
    tier2?: Tier2TlsPlan | null;
    effectiveBackboneMode?: EffectiveBackboneNetworkMode;
    freeTlsTiersEnabled?: boolean;
  },
): BackboneTierId[] {
  const tier2Enabled = Boolean(opts.tier2);
  const ladderOpts = {
    tier2Enabled,
    freeTlsTiersEnabled: opts.freeTlsTiersEnabled,
  };
  if (opts.effectiveBackboneMode != null) {
    return buildBackboneLadderForMode(config, opts.effectiveBackboneMode, ladderOpts);
  }
  return buildDefaultBackboneLadder(config, ladderOpts);
}

function ladderHas(ladder: BackboneTierId[], tier: BackboneTierId): boolean {
  return ladder.includes(tier);
}

function freeVlessTlsServerName(config: RelayPairConfig, tier2Plan: Tier2TlsPlan | null): string {
  if (tier2Plan?.domain) return tier2Plan.domain;
  const tlsName = config.exitAddresses.tlsName?.trim();
  if (tlsName && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tlsName)) return tlsName;
  return defaultSslipDomainForExit(config.exitAddresses.ipv4.trim());
}

function freeVlessTlsCertFiles(tier2Plan: Tier2TlsPlan | null, exitEtc: string): {
  certificateFile: string;
  keyFile: string;
} {
  if (tier2Plan) {
    return { certificateFile: tier2Plan.certPath, keyFile: tier2Plan.keyPath };
  }
  const certDir = `${exitEtc}/certs/free-tls`;
  return {
    certificateFile: `${certDir}/fullchain.pem`,
    keyFile: `${certDir}/privkey.pem`,
  };
}

function freedomAllowAll(tag: string, extra?: Record<string, unknown>): Json {
  return {
    tag,
    protocol: "freedom",
    settings: {
      finalRules: [{ action: "allow" }],
      ...(extra ?? {}),
    },
  };
}

/** Sidecar forwards on exit must allow loopback redirects (Xray 25.8+ freedom finalRules). */
export function freedomLoopbackRedirect(tag: string, host: string, port: number): Json {
  return freedomAllowAll(tag, { redirect: `${host}:${port}` });
}

/** Match dokodemo-forwarded backbone traffic only (loopback dest), not public :443 probes. */
export const EXIT_SIDECAR_FORWARD_LOOPBACK_IPS = ["127.0.0.1"] as const;

export function exitSidecarForwardRoutingRule(opts: {
  inboundTag: string[];
  port: number;
  outboundTag: string;
}): Json {
  return {
    type: "field",
    inboundTag: opts.inboundTag,
    ip: [...EXIT_SIDECAR_FORWARD_LOOPBACK_IPS],
    port: opts.port,
    outboundTag: opts.outboundTag,
  };
}

function vlessFlatOutbound(opts: {
  tag: string;
  address: string;
  port: number;
  id: string;
  flow?: string;
  encryption?: string;
  reverse?: { tag: string };
  streamSettings: Json;
  mux?: Record<string, unknown>;
}): Json {
  const settings: Json = {
    address: opts.address,
    port: opts.port,
    id: opts.id,
    encryption: opts.encryption ?? "none",
  };
  if (opts.flow) settings.flow = opts.flow;
  if (opts.reverse) settings.reverse = opts.reverse;
  return {
    tag: opts.tag,
    protocol: "vless",
    settings,
    streamSettings: opts.streamSettings,
    ...(opts.mux ? { mux: opts.mux } : {}),
  };
}

function tier1Outbound(
  exitIp: string,
  port: number,
  uuid: string,
  reality: { publicKey: string; shortId: string; sni: string },
): Json {
  return vlessFlatOutbound({
    tag: "tier1-reality",
    address: exitIp,
    port,
    id: uuid,
    streamSettings: withTcpSockopt({
      network: "tcp",
      security: "reality",
      realitySettings: {
        serverName: reality.sni,
        publicKey: reality.publicKey,
        shortId: reality.shortId,
        fingerprint: "chrome",
      },
    }),
  });
}

function tier2Outbound(exitIp: string, domain: string, port: number, uuid: string): Json {
  return vlessFlatOutbound({
    tag: "tier2-xhttp-tls",
    address: exitIp,
    port,
    id: uuid,
    streamSettings: withTcpSockopt({
      network: "xhttp",
      security: "tls",
      tlsSettings: { serverName: domain, alpn: ["h2"], allowInsecure: false },
      xhttpSettings: {
        path: "/cdn-cgi/trace",
        mode: "auto",
        extra: {
          xmux: {
            hKeepAlivePeriod: 20,
            hMaxReusableSecs: 55,
          },
        },
      },
    }),
  });
}

function tier6CdnOutbound(cf: CdnFallbackEndpoint, uuid: string, secrets: RelayPairSecrets): Json {
  const domain = cf.deliveryDomain!;
  if (cf.vlessencEnabled && !secrets.cdnVlessencClientEncryption?.trim()) {
    throw new Error("relay render: tier6-cdn requires cdnVlessencClientEncryption when vlessenc is enabled");
  }
  const encryption =
    cf.vlessencEnabled && secrets.cdnVlessencClientEncryption
      ? secrets.cdnVlessencClientEncryption
      : "none";
  return vlessFlatOutbound({
    tag: "tier6-cdn",
    address: domain,
    port: 443,
    id: uuid,
    encryption,
    streamSettings: withTcpSockopt({
      network: "xhttp",
      security: "tls",
      tlsSettings: {
        serverName: domain,
        alpn: ["h2"],
        fingerprint: "chrome",
        allowInsecure: false,
      },
      xhttpSettings: {
        path: cf.xhttpPath,
        host: domain,
        mode: "packet-up",
        extra: xhttpExtra(cf),
      },
    }),
  });
}

/** SOCKS to sing-box UDP bridge ({@link renderBackboneUdpBridgeJson}); hy2/tuic terminate in sing-box, not Xray. */
function udpBridgeSocksOutbound(tag: string, port: number): Json {
  return {
    tag,
    protocol: "socks",
    settings: { address: "127.0.0.1", port },
  };
}

function free1Ss2022Outbound(exitIp: string, port: number, password: string): Json {
  return {
    tag: "free1-ss2022",
    protocol: "shadowsocks",
    settings: {
      servers: [
        {
          address: exitIp,
          port,
          method: "2022-blake3-aes-128-gcm",
          password,
        },
      ],
    },
  };
}

function free2VlessTlsOutbound(
  exitIp: string,
  port: number,
  uuid: string,
  serverName: string,
): Json {
  return vlessFlatOutbound({
    tag: "free2-vless-tls",
    address: exitIp,
    port,
    id: uuid,
    flow: "xtls-rprx-vision",
    streamSettings: withTcpSockopt({
      network: "tcp",
      security: "tls",
      tlsSettings: {
        serverName,
        alpn: ["h2", "http/1.1"],
        fingerprint: "chrome",
        allowInsecure: false,
      },
    }),
  });
}

function free5VlessGrpcOutbound(
  exitIp: string,
  port: number,
  uuid: string,
  serverName: string,
): Json {
  return vlessFlatOutbound({
    tag: "free5-vless-grpc",
    address: exitIp,
    port,
    id: uuid,
    streamSettings: withTcpSockopt({
      network: "grpc",
      security: "tls",
      tlsSettings: {
        serverName,
        alpn: ["h2"],
        fingerprint: "chrome",
        allowInsecure: false,
      },
      grpcSettings: {
        serviceName: FREE_VLESS_GRPC_SERVICE,
      },
    }),
  });
}

type TierProbePort = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export function renderEntryBackboneXray(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  services: RatholeServiceDef[],
  ctx: RelayRenderContext,
  opts: BackboneRenderOpts,
): string {
  const layout = backboneLayout(ctx);
  const exitIp = config.exitAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const ruExitUuid = backboneRuExitVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const ssPassword = backboneSs2022PasswordFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  const ladder = resolveBackboneLadder(config, opts);
  const freeTlsPlan = opts.freeTls ?? opts.tier2 ?? null;
  const freeTlsName = freeVlessTlsServerName(config, freeTlsPlan);

  const needsReality =
    ladderHas(ladder, "tier1-reality") ||
    ladderHas(ladder, "tier5-reverse");
  if (needsReality && (!reality?.publicKeyB64 || !reality.privateKeyB64 || !reality.shortIds[0])) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }

  const tierOutbounds: Json[] = [];
  if (ladderHas(ladder, "tier1-reality") && reality) {
    tierOutbounds.push(
      tier1Outbound(exitIp, layout.tier1RealityPort, uuid, {
        publicKey: reality.publicKeyB64,
        shortId: reality.shortIds[0]!,
        sni: DEFAULT_TCP_REALITY_SNI,
      }),
    );
  }
  if (ladderHas(ladder, "tier2-xhttp-tls") && opts.tier2) {
    tierOutbounds.push(tier2Outbound(exitIp, opts.tier2.domain, layout.tier2XhttpTlsPort, uuid));
  }
  if (ladderHas(ladder, "free1-ss2022")) {
    tierOutbounds.push(free1Ss2022Outbound(exitIp, layout.free1Ss2022Port, ssPassword));
  }
  if (ladderHas(ladder, "free2-vless-tls")) {
    tierOutbounds.push(free2VlessTlsOutbound(exitIp, layout.free2VlessTlsPort, uuid, freeTlsName));
  }
  if (ladderHas(ladder, "free5-vless-grpc")) {
    tierOutbounds.push(free5VlessGrpcOutbound(exitIp, layout.free5VlessGrpcPort, uuid, freeTlsName));
  }
  if (ladderHas(ladder, "tier3-hy2")) {
    tierOutbounds.push(udpBridgeSocksOutbound("tier3-hy2", layout.tier3Hy2SocksPort));
  }
  if (ladderHas(ladder, "free3-hy2")) {
    tierOutbounds.push(udpBridgeSocksOutbound("free3-hy2", layout.tier3Hy2SocksPort));
  }
  if (ladderHas(ladder, "tier4-tuic")) {
    tierOutbounds.push(udpBridgeSocksOutbound("tier4-tuic", layout.tier4TuicSocksPort));
  }
  if (ladderHas(ladder, "free4-tuic")) {
    tierOutbounds.push(udpBridgeSocksOutbound("free4-tuic", layout.tier4TuicSocksPort));
  }

  const cdnCf = activeCdnFallback(config);
  if (ladderHas(ladder, "tier6-cdn") && cdnCf) {
    tierOutbounds.push(tier6CdnOutbound(cdnCf, backboneTier6CdnVlessUuid(secrets), secrets));
  }

  const plan = opts.terminationPlan;
  const forwardServices = plan
    ? ratholeServicesForEntryForwards(services, plan)
    : services;
  const chainSocksPort = layout.chainSocksPort;
  const chainDialLocalPort = layout.chainDialLocalPort;
  const chainGwPort = layout.chainGwPort;
  const chainEarly =
    plan?.early === true && chainSocksPort != null && chainDialLocalPort != null && chainGwPort != null;

  const chainUuid = chainEarly ? chainGatewayUuidFromSyncKey(secrets.subscriptionSyncKey) : null;
  const chainOutbounds: Json[] =
    chainEarly && chainUuid
      ? [
          vlessFlatOutbound({
            tag: "chain-link-out",
            address: "127.0.0.1",
            port: chainDialLocalPort!,
            id: chainUuid,
            streamSettings: { network: "tcp", security: "none" },
          }),
        ]
      : [];

  const outbounds: Json[] = [
    ...tierOutbounds,
    ...chainOutbounds,
    freedomAllowAll("direct"),
    { tag: "block", protocol: "blackhole", settings: {} },
  ];

  const probeTiers = probeableBackboneTiers(ladder);
  const probeInbounds = probeTiers.flatMap((tier) => {
    const num = tierProbeNumber(tier);
    const inbound = probeInboundTag(tier);
    const probePort = num != null ? layout.tierProbePorts[num as TierProbePort] : undefined;
    if (num == null || !inbound || probePort == null) return [];
    return [
      {
        tag: inbound,
        listen: "127.0.0.1",
        port: probePort,
        protocol: "socks",
        settings: { auth: "noauth", udp: true },
      },
    ];
  });

  const routingRules: Json[] = [{ type: "field", inboundTag: ["api-in"], outboundTag: "api" }];
  if (chainEarly) {
    routingRules.push({
      type: "field",
      inboundTag: ["chain-socks-in"],
      outboundTag: "chain-link-out",
    });
  }
  for (const tier of probeTiers) {
    const ruleTag = probeRuleTag(tier);
    const inbound = probeInboundTag(tier);
    if (!ruleTag || !inbound) continue;
    routingRules.push({
      type: "field",
      inboundTag: [inbound],
      outboundTag: tier,
      ruleTag,
    });
  }
  const tier5Enabled = ladderHas(ladder, "tier5-reverse");
  if (tier5Enabled && reality) {
    routingRules.push({
      type: "field",
      inboundTag: ["tier5-reverse-accept-in"],
      user: ["ru-exit@exit"],
      outboundTag: "direct",
      ruleTag: "ru-exit-direct",
    });
    routingRules.push({
      type: "field",
      inboundTag: ["tier5-portal-in"],
      outboundTag: TIER5_REVERSE_PORTAL_OUTBOUND_TAG,
      ruleTag: "tier5-portal-route",
    });
  }

  const doc = {
    log: { loglevel: "warning" },
    api: {
      tag: "api",
      listen: `127.0.0.1:${layout.xrayApiPort}`,
      services: ["RoutingService", "HandlerService"],
    },
    inbounds: [
      {
        tag: "api-in",
        listen: "127.0.0.1",
        port: layout.xrayApiInPort,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
      },
      ...(tier5Enabled && reality
        ? [
            {
              tag: "tier5-portal-in",
              listen: "127.0.0.1",
              port: layout.tier5PortalInPort,
              protocol: "tunnel",
            },
            {
              tag: "tier5-reverse-accept-in",
              listen: "0.0.0.0",
              port: layout.tier5ReversePort,
              protocol: "vless",
              settings: {
                clients: [
                  {
                    id: uuid,
                    email: "backbone-reverse@exit",
                    reverse: { tag: TIER5_REVERSE_PORTAL_OUTBOUND_TAG },
                  },
                  { id: ruExitUuid, email: "ru-exit@exit" },
                ],
                decryption: "none",
              },
              streamSettings: withTcpSockopt({
                network: "tcp",
                security: "reality",
                realitySettings: {
                  dest: `${DEFAULT_TCP_REALITY_SNI}:443`,
                  serverNames: [DEFAULT_TCP_REALITY_SNI],
                  privateKey: reality.privateKeyB64,
                  shortIds: reality.shortIds,
                },
              }),
            },
          ]
        : []),
      {
        tag: "active-probe-in",
        listen: "127.0.0.1",
        port: layout.activeProbePort,
        protocol: "socks",
        settings: { auth: "noauth", udp: true },
      },
      ...probeInbounds,
      ...(chainEarly
        ? [
            {
              tag: "chain-socks-in",
              listen: "127.0.0.1",
              port: chainSocksPort,
              protocol: "socks",
              settings: { auth: "noauth", udp: true },
            },
            {
              tag: "chain-dial-in",
              listen: "127.0.0.1",
              port: chainDialLocalPort,
              protocol: "dokodemo-door",
              settings: {
                network: "tcp,udp",
                address: "127.0.0.1",
                port: chainGwPort,
                followRedirect: false,
              },
              sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
            },
          ]
        : []),
      ...entryForwardInbounds(forwardServices),
    ],
    outbounds,
    routing: {
      domainStrategy: "AsIs",
      rules: routingRules,
    },
  };
  return `${JSON.stringify(mergeXrayOnChainObservabilityLog(doc), null, 2)}\n`;
}

export function renderExitBackboneXray(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  services: RatholeServiceDef[],
  ctx: RelayRenderContext,
  opts: Omit<BackboneRenderOpts, "activeTier">,
): string {
  const layout = backboneLayout(ctx);
  const chainGwPort = opts.terminationPlan?.early === true ? layout.chainGwPort : undefined;
  const entryIp = config.entryAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const ruExitUuid = backboneRuExitVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const ssPassword = backboneSs2022PasswordFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  const tier2Plan = opts.tier2;
  const freeTlsPlan = opts.freeTls ?? opts.tier2 ?? null;
  const ladder = resolveBackboneLadder(config, opts);
  const tier5Enabled = ladderHas(ladder, "tier5-reverse");
  const freeTlsName = freeVlessTlsServerName(config, freeTlsPlan);
  const freeTlsCerts = freeVlessTlsCertFiles(freeTlsPlan, layout.exitEtc);

  const needsReality =
    ladderHas(ladder, "tier1-reality") ||
    tier5Enabled;
  if (needsReality && (!reality?.privateKeyB64 || !reality.shortIds[0] || !reality.publicKeyB64)) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }

  const inbounds: Json[] = [
    ...(isTieredIsolatedPair(config) ? [] : [exitForwardDispatcherInbound()]),
    {
      tag: "ru-hub",
      listen: "127.0.0.1",
      port: layout.ruHubSocksPort,
      protocol: "socks",
      settings: { auth: "noauth", udp: true },
    },
  ];

  if (ladderHas(ladder, "tier1-reality") && reality) {
    inbounds.unshift({
      tag: "tier1-reality-in",
      listen: "0.0.0.0",
      port: layout.tier1RealityPort,
      protocol: "vless",
      settings: { clients: [{ id: uuid, email: "backbone@entry" }], decryption: "none" },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: {
          dest: `${DEFAULT_TCP_REALITY_SNI}:443`,
          serverNames: [DEFAULT_TCP_REALITY_SNI],
          privateKey: reality.privateKeyB64,
          shortIds: reality.shortIds,
        },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    });
  }

  if (ladderHas(ladder, "tier2-xhttp-tls") && opts.tier2) {
    inbounds.push({
      tag: "tier2-xhttp-in",
      listen: "127.0.0.1",
      port: layout.tier2XhttpInternalPort,
      protocol: "vless",
      settings: { clients: [{ id: uuid, email: "backbone-xhttp@entry" }], decryption: "none" },
      streamSettings: {
        network: "xhttp",
        security: "none",
        xhttpSettings: { path: "/cdn-cgi/trace", mode: "auto" },
      },
    });
  }

  if (ladderHas(ladder, "free1-ss2022")) {
    inbounds.push({
      tag: "free1-ss2022-in",
      listen: "0.0.0.0",
      port: layout.free1Ss2022Port,
      protocol: "shadowsocks",
      settings: {
        method: "2022-blake3-aes-128-gcm",
        password: ssPassword,
        network: "tcp,udp",
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    });
  }

  if (ladderHas(ladder, "free2-vless-tls")) {
    inbounds.push({
      tag: "free2-vless-tls-in",
      listen: "0.0.0.0",
      port: layout.free2VlessTlsPort,
      protocol: "vless",
      settings: {
        clients: [{ id: uuid, email: "backbone-free-tls@entry", flow: "xtls-rprx-vision" }],
        decryption: "none",
      },
      streamSettings: {
        network: "tcp",
        security: "tls",
        tlsSettings: {
          serverName: freeTlsName,
          alpn: ["h2", "http/1.1"],
          certificates: [freeTlsCerts],
        },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    });
  }

  if (ladderHas(ladder, "free5-vless-grpc")) {
    inbounds.push({
      tag: "free5-vless-grpc-in",
      listen: "0.0.0.0",
      port: layout.free5VlessGrpcPort,
      protocol: "vless",
      settings: {
        clients: [{ id: uuid, email: "backbone-free-grpc@entry" }],
        decryption: "none",
      },
      streamSettings: {
        network: "grpc",
        security: "tls",
        tlsSettings: {
          serverName: freeTlsName,
          alpn: ["h2"],
          certificates: [freeTlsCerts],
        },
        grpcSettings: {
          serviceName: FREE_VLESS_GRPC_SERVICE,
        },
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    });
  }

  const backboneInboundTags = [
    ...(ladderHas(ladder, "tier1-reality") ? ["tier1-reality-in"] : []),
    ...(ladderHas(ladder, "tier2-xhttp-tls") && opts.tier2 ? ["tier2-xhttp-in"] : []),
    ...(ladderHas(ladder, "free1-ss2022") ? ["free1-ss2022-in"] : []),
    ...(ladderHas(ladder, "free2-vless-tls") ? ["free2-vless-tls-in"] : []),
    ...(ladderHas(ladder, "free5-vless-grpc") ? ["free5-vless-grpc-in"] : []),
  ];
  const tier5BridgeTag = TIER5_REVERSE_BRIDGE_INBOUND_TAG;

  const localOutbounds: Json[] = [
    ...services.map((svc) =>
      freedomLoopbackRedirect(
        `local-${svc.name}`,
        svc.exitLocalHost ?? "127.0.0.1",
        svc.exitLocalPort,
      ),
    ),
    ...(chainGwPort != null ? [freedomLoopbackRedirect("local-chain-gw", "127.0.0.1", chainGwPort)] : []),
  ];

  const tier5ReverseDialOutbounds: Json[] =
    tier5Enabled && reality
      ? Array.from({ length: TIER5_REVERSE_WORKER_COUNT }, (_, i) => {
          const idx = i + 1;
          return vlessFlatOutbound({
            tag: tier5ReverseDialOutboundTag(idx),
            address: entryIp,
            port: layout.tier5ReversePort,
            id: uuid,
            reverse: { tag: TIER5_REVERSE_BRIDGE_INBOUND_TAG },
            streamSettings: withTier5ReverseTcpSockopt({
              network: "tcp",
              security: "reality",
              realitySettings: {
                serverName: DEFAULT_TCP_REALITY_SNI,
                publicKey: reality.publicKeyB64,
                shortId: reality.shortIds[0],
                fingerprint: "chrome",
              },
            }),
          });
        })
      : [];

  const ruExitOutbound: Json | null =
    tier5Enabled && reality && entryIp
      ? vlessFlatOutbound({
          tag: "ru-exit",
          address: entryIp,
          port: layout.tier5ReversePort,
          id: ruExitUuid,
          streamSettings: withTier5ReverseTcpSockopt({
            network: "tcp",
            security: "reality",
            realitySettings: {
              serverName: DEFAULT_TCP_REALITY_SNI,
              publicKey: reality.publicKeyB64,
              shortId: reality.shortIds[0],
              fingerprint: "chrome",
            },
          }),
        })
      : null;

  const chainGwRules: Json[] =
    chainGwPort != null
      ? backboneInboundTags.map((inbound) =>
          exitSidecarForwardRoutingRule({
            inboundTag: [inbound],
            port: chainGwPort,
            outboundTag: "local-chain-gw",
          }),
        )
      : [];
  const tier5ChainGwRules: Json[] =
    tier5Enabled && chainGwPort != null
      ? [
          exitSidecarForwardRoutingRule({
            inboundTag: [tier5BridgeTag],
            port: chainGwPort,
            outboundTag: "local-chain-gw",
          }),
        ]
      : [];

  const forwardPortRules = services.map((svc) =>
    exitSidecarForwardRoutingRule({
      inboundTag: backboneInboundTags,
      port: svc.exitLocalPort,
      outboundTag: `local-${svc.name}`,
    }),
  );
  const tier5ForwardPortRules = tier5Enabled
    ? services.map((svc) =>
        exitSidecarForwardRoutingRule({
          inboundTag: [tier5BridgeTag],
          port: svc.exitLocalPort,
          outboundTag: `local-${svc.name}`,
        }),
      )
    : [];

  const routingRules: Json[] = [
    {
      type: "field",
      inboundTag: ["ru-hub"],
      outboundTag: ruExitOutbound ? "ru-exit" : "direct",
    },
    ...(tier5Enabled
      ? [
          {
            type: "field",
            inboundTag: [tier5BridgeTag],
            domain: [`full:${layout.tier5ReverseDomain}`],
            balancerTag: "tier5-reverse-balancer",
          },
        ]
      : []),
    ...tier5ChainGwRules,
    ...chainGwRules,
    ...tier5ForwardPortRules,
    ...forwardPortRules,
    ...(tier5Enabled
      ? [{ type: "field", inboundTag: [tier5BridgeTag], outboundTag: "direct" }]
      : []),
    {
      type: "field",
      inboundTag: backboneInboundTags,
      outboundTag: "direct",
    },
  ];

  const doc = {
    log: { loglevel: "warning" },
    inbounds,
    outbounds: [
      ...tier5ReverseDialOutbounds,
      ...(ruExitOutbound ? [ruExitOutbound] : []),
      freedomAllowAll("direct", { domainStrategy: "UseIPv4" }),
      ...localOutbounds,
      {
        tag: "block",
        protocol: "blackhole",
        settings: {},
      },
    ],
    routing: {
      domainStrategy: "AsIs",
      ...(tier5Enabled
        ? {
            balancers: [
              {
                tag: "tier5-reverse-balancer",
                selector: [...TIER5_REVERSE_DIAL_OUTBOUND_TAGS],
                strategy: { type: "random" },
              },
            ],
          }
        : {}),
      rules: routingRules,
    },
  };
  return `${JSON.stringify(mergeXrayOnChainObservabilityLog(doc), null, 2)}\n`;
}

export function renderBackboneLadderFile(
  config: RelayPairConfig,
  ladderOpts: { tier2Enabled: boolean; freeTlsTiersEnabled?: boolean },
  services?: RatholeServiceDef[],
  effectiveBackboneMode?: EffectiveBackboneNetworkMode,
  terminationPlan?: EntryTerminationPlan,
): string {
  const servicesList = services ?? config.ratholeServices ?? [];
  const ladder =
    effectiveBackboneMode != null
      ? buildBackboneLadderForMode(config, effectiveBackboneMode, ladderOpts)
      : buildDefaultBackboneLadder(config, ladderOpts);
  const fwdTags = terminationPlan
    ? entryForwardInboundTagsForPlan(servicesList, terminationPlan)
    : entryForwardInboundTags(servicesList);
  return serializeBackboneLadder(ladder, fwdTags);
}

export function renderExitTier2NginxVhost(
  plan: Tier2TlsPlan,
  ctx: RelayRenderContext,
): string {
  const layout = backboneLayout(ctx);
  return `# vpn-manager backbone tier2 (XHTTP TLS behind nginx)
server {
  listen ${layout.tier2XhttpTlsPort} ssl http2;
  listen [::]:${layout.tier2XhttpTlsPort} ssl http2;
  server_name ${plan.domain};
  ssl_certificate ${plan.certPath};
  ssl_certificate_key ${plan.keyPath};
  location /cdn-cgi/trace {
    proxy_http_version 1.1;
    proxy_pass http://127.0.0.1:${layout.tier2XhttpInternalPort};
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
`;
}