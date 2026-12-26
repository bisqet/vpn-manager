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
import { backboneLayout } from "../relayBackboneLayout";
import { buildDefaultBackboneLadder, serializeBackboneLadder } from "./ladder";
import { entryForwardInboundTags, entryForwardInbounds, exitForwardDispatcherInbound } from "./renderForwards";
import type { Tier2TlsPlan } from "./tier2Domain";
import type { BackboneTierId } from "./tiers";
import { probeInboundTag, probeRuleTag, probeableBackboneTiers, tierProbeNumber } from "./tiers";
import { tier5ReverseTcpSockopt, withTcpSockopt, withTier5ReverseTcpSockopt } from "./tcpSockopt";
import { backboneTier6CdnVlessUuid, backboneVlessUuidFromSyncKey } from "./vlessUuid";
import { mergeXrayOnChainObservabilityLog } from "../../observability/onChainLogConfig";

type Json = Record<string, unknown>;

const REALITY_BACKBONE_TAG = "relay-backbone-reality";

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

export function renderEntryBackboneXray(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  services: RatholeServiceDef[],
  ctx: RelayRenderContext,
  opts: { tier2?: Tier2TlsPlan | null; activeTier?: BackboneTierId },
): string {
  const layout = backboneLayout(ctx);
  const exitIp = config.exitAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  if (!reality?.publicKeyB64 || !reality.privateKeyB64 || !reality.shortIds[0]) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }
  const ladder = buildDefaultBackboneLadder(config, {
    tier2Enabled: Boolean(opts.tier2),
  });
  const outbounds: Json[] = [
    tier1Outbound(exitIp, layout.tier1RealityPort, uuid, {
      publicKey: reality.publicKeyB64,
      shortId: reality.shortIds[0]!,
      sni: DEFAULT_TCP_REALITY_SNI,
    }),
    freedomAllowAll("direct"),
    { tag: "block", protocol: "blackhole", settings: {} },
    udpBridgeSocksOutbound("tier3-hy2", layout.tier3Hy2SocksPort),
    udpBridgeSocksOutbound("tier4-tuic", layout.tier4TuicSocksPort),
  ];

  if (opts.tier2) {
    outbounds.splice(
      1,
      0,
      tier2Outbound(exitIp, opts.tier2.domain, layout.tier2XhttpTlsPort, uuid),
    );
  }

  const cdnCf = activeCdnFallback(config);
  if (ladder.includes("tier6-cdn") && cdnCf) {
    outbounds.push(tier6CdnOutbound(cdnCf, backboneTier6CdnVlessUuid(secrets), secrets));
  }

  const probeTiers = probeableBackboneTiers(ladder);
  const probeInbounds = probeTiers.flatMap((tier) => {
    const num = tierProbeNumber(tier);
    const inbound = probeInboundTag(tier);
    if (num == null || !inbound) return [];
    return [
      {
        tag: inbound,
        listen: "127.0.0.1",
        port: layout.tierProbePorts[num as 1 | 2 | 3 | 4 | 5],
        protocol: "socks",
        settings: { auth: "noauth", udp: true },
      },
    ];
  });

  const routingRules: Json[] = [{ type: "field", inboundTag: ["api-in"], outboundTag: "api" }];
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
  const tier5Enabled = ladder.includes("tier5-reverse");
  if (tier5Enabled) {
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
        port: layout.xrayApiPort + 1,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
      },
      ...(tier5Enabled
        ? [
            {
              tag: "tier5-portal-in",
              listen: "127.0.0.1",
              port: layout.xrayApiPort + 2,
              protocol: "tunnel",
            },
            {
              tag: "tier5-reverse-accept-in",
              listen: "0.0.0.0",
              port: layout.tier1RealityPort,
              protocol: "vless",
              settings: {
                clients: [
                  {
                    id: uuid,
                    email: "backbone-reverse@exit",
                    reverse: { tag: TIER5_REVERSE_PORTAL_OUTBOUND_TAG },
                  },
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
      ...entryForwardInbounds(services),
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
  opts: { tier2?: Tier2TlsPlan | null },
): string {
  const layout = backboneLayout(ctx);
  const entryIp = config.entryAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  if (!reality?.privateKeyB64 || !reality.shortIds[0] || !reality.publicKeyB64) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }

  const tier2Plan = opts.tier2;
  const ladder = buildDefaultBackboneLadder(config, {
    tier2Enabled: Boolean(tier2Plan),
  });
  const tier5Enabled = ladder.includes("tier5-reverse");

  const inbounds: Json[] = [
    {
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
    },
    exitForwardDispatcherInbound(),
    {
      tag: "ru-hub",
      listen: "127.0.0.1",
      port: layout.ruHubSocksPort,
      protocol: "socks",
      settings: { auth: "noauth", udp: true },
    },
  ];

  if (opts.tier2) {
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

  const backboneInboundTags = ["tier1-reality-in", ...(opts.tier2 ? ["tier2-xhttp-in"] : [])];
  const tier5BridgeTag = TIER5_REVERSE_BRIDGE_INBOUND_TAG;

  const localOutbounds: Json[] = services.map((svc) =>
    freedomLoopbackRedirect(
      `local-${svc.name}`,
      svc.exitLocalHost ?? "127.0.0.1",
      svc.exitLocalPort,
    ),
  );

  const tier5ReverseDialOutbounds: Json[] = tier5Enabled
    ? Array.from({ length: TIER5_REVERSE_WORKER_COUNT }, (_, i) => {
        const idx = i + 1;
        return vlessFlatOutbound({
          tag: tier5ReverseDialOutboundTag(idx),
          address: entryIp,
          port: layout.tier1RealityPort,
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
    { type: "field", inboundTag: ["ru-hub"], outboundTag: "direct" },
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
  tier2Enabled: boolean,
  services?: RatholeServiceDef[],
): string {
  const servicesList = services ?? config.ratholeServices ?? [];
  return serializeBackboneLadder(
    buildDefaultBackboneLadder(config, { tier2Enabled }),
    entryForwardInboundTags(servicesList),
  );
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