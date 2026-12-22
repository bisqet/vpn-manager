import { DEFAULT_TCP_REALITY_SNI } from "../relaySidecarAuth";
import type { RatholeServiceDef, RelayPairConfig, RelayPairSecrets } from "../types";
import {
  BACKBONE_ACTIVE_PROBE_PORT,
  BACKBONE_API_PORT,
  BACKBONE_TIER5_REVERSE_DOMAIN,
  TIER5_REVERSE_DIAL_OUTBOUND_TAGS,
  TIER5_REVERSE_WORKER_COUNT,
  tier5ReverseDialOutboundTag,
  BACKBONE_TIER_PROBE_BASE_PORT,
  TIER1_REALITY_PORT,
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
  UDP_BRIDGE_SOCKS_PORT,
} from "./constants";
import { buildDefaultBackboneLadder, serializeBackboneLadder } from "./ladder";
import { entryForwardInboundTags, entryForwardInbounds, exitForwardDispatcherInbound } from "./renderForwards";
import type { Tier2TlsPlan } from "./tier2Domain";
import type { BackboneTierId } from "./tiers";
import { probeInboundTag, probeRuleTag, probeableBackboneTiers, tierProbeNumber } from "./tiers";
import { tier5ReverseTcpSockopt, withTcpSockopt, withTier5ReverseTcpSockopt } from "./tcpSockopt";
import { backboneVlessUuidFromSyncKey } from "./vlessUuid";

type Json = Record<string, unknown>;

const REALITY_BACKBONE_TAG = "relay-backbone-reality";

function muxSettings(): Record<string, unknown> {
  return { enabled: true, concurrency: 8, xudpConcurrency: 16, xudpProxyUDP443: "reject" };
}

function tier1Outbound(
  exitIp: string,
  port: number,
  uuid: string,
  reality: { publicKey: string; shortId: string; sni: string },
): Json {
  return {
    tag: "tier1-reality",
    protocol: "vless",
    settings: {
      vnext: [{ address: exitIp, port, users: [{ id: uuid, encryption: "none", flow: "xtls-rprx-vision" }] }],
    },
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
  };
}

function tier2Outbound(exitIp: string, domain: string, port: number, uuid: string): Json {
  return {
    tag: "tier2-xhttp-tls",
    protocol: "vless",
    settings: {
      vnext: [{ address: exitIp, port, users: [{ id: uuid, encryption: "none" }] }],
    },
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
    mux: muxSettings(),
  };
}

function tier3Hy2DirectOutbound(exitIp: string, port: number, password: string, obfs: string, sni: string): Json {
  return {
    tag: "hy2-dial",
    protocol: "hysteria2",
    settings: { servers: [{ address: exitIp, port, password, obfs, obfsPassword: obfs }] },
    streamSettings: { tls: { serverName: sni, allowInsecure: true } },
  };
}

function tier4TuicDirectOutbound(exitIp: string, port: number, uuid: string, sni: string): Json {
  return {
    tag: "tuic-dial",
    protocol: "tuic",
    settings: { servers: [{ address: exitIp, port, uuid, password: uuid }] },
    streamSettings: { tls: { serverName: sni, alpn: ["h3"] } },
  };
}

export function renderEntryBackboneXray(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  services: RatholeServiceDef[],
  opts: { tier2?: Tier2TlsPlan | null; activeTier?: BackboneTierId },
): string {
  const exitIp = config.exitAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  if (!reality?.publicKeyB64 || !reality.shortIds[0]) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }
  const ladder = buildDefaultBackboneLadder(config, {
    tier2Enabled: Boolean(opts.tier2),
  });
  const active = opts.activeTier ?? ladder[0] ?? "tier5-reverse";
  const forwardTags = entryForwardInboundTags(services);
  const hy2Port = services.find((s) => s.name === "hy2")?.exitLocalPort ?? 443;
  const tuicPort = services.find((s) => s.name === "tuic")?.exitLocalPort ?? 15831;
  const tlsSni = opts.tier2?.domain ?? config.exitAddresses.tlsName ?? "example.com";

  const outbounds: Json[] = [
    tier1Outbound(exitIp, TIER1_REALITY_PORT, uuid, {
      publicKey: reality.publicKeyB64,
      shortId: reality.shortIds[0]!,
      sni: DEFAULT_TCP_REALITY_SNI,
    }),
    { tag: "direct", protocol: "freedom", settings: {} },
    { tag: "block", protocol: "blackhole", settings: {} },
    tier3Hy2DirectOutbound(exitIp, hy2Port, uuid, secrets.hy2ObfsPassword ?? "obfs", tlsSni),
    tier4TuicDirectOutbound(exitIp, tuicPort, uuid, tlsSni),
    { tag: "tier3-hy2", protocol: "socks", settings: { servers: [{ address: "127.0.0.1", port: UDP_BRIDGE_SOCKS_PORT }] } },
    { tag: "tier4-tuic", protocol: "socks", settings: { servers: [{ address: "127.0.0.1", port: UDP_BRIDGE_SOCKS_PORT }] } },
  ];

  if (opts.tier2) {
    outbounds.splice(1, 0, tier2Outbound(exitIp, opts.tier2.domain, TIER2_XHTTP_TLS_PORT, uuid));
  }

  if (ladder.includes("tier6-cdn") && config.cdnFallback) {
    const cf = config.cdnFallback;
    outbounds.push({
      tag: "tier6-cdn",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: cf.cdnDeliveryDomain,
            port: 443,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
      streamSettings: withTcpSockopt({
        network: "xhttp",
        security: "tls",
        tlsSettings: { serverName: cf.cdnDeliveryDomain, allowInsecure: false },
        xhttpSettings: { path: cf.xhttpPath, mode: "packet-up" },
      }),
    });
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
        port: BACKBONE_TIER_PROBE_BASE_PORT + num - 1,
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
  routingRules.push({
    type: "field",
    inboundTag: ["active-probe-in"],
    outboundTag: active,
    ruleTag: "active-probe-route",
  });
  routingRules.push({
    type: "field",
    inboundTag: forwardTags.length > 0 ? forwardTags : ["fwd-subs"],
    outboundTag: active,
    ruleTag: "active-backbone",
  });

  const doc = {
    log: { loglevel: "warning" },
    reverse: {
      portals: [{ tag: "tier5-reverse", domain: BACKBONE_TIER5_REVERSE_DOMAIN }],
    },
    api: {
      tag: "api",
      listen: `127.0.0.1:${BACKBONE_API_PORT}`,
      services: ["RoutingService", "HandlerService"],
    },
    inbounds: [
      {
        tag: "api-in",
        listen: "127.0.0.1",
        port: BACKBONE_API_PORT + 1,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
      },
      {
        tag: "tier5-portal-in",
        listen: "127.0.0.1",
        port: BACKBONE_API_PORT + 2,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1", port: 1, network: "tcp" },
        streamSettings: { sockopt: tier5ReverseTcpSockopt() },
      },
      {
        tag: "active-probe-in",
        listen: "127.0.0.1",
        port: BACKBONE_ACTIVE_PROBE_PORT,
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
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function renderExitBackboneXray(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  services: RatholeServiceDef[],
  opts: { tier2?: Tier2TlsPlan | null },
): string {
  const entryIp = config.entryAddresses.ipv4;
  const uuid = backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
  const reality = secrets.panelRealityByTag?.[REALITY_BACKBONE_TAG];
  if (!reality?.privateKeyB64 || !reality.shortIds[0] || !reality.publicKeyB64) {
    throw new Error("relay render: missing relay-backbone-reality material");
  }

  const inbounds: Json[] = [
    {
      tag: "tier1-reality-in",
      listen: "0.0.0.0",
      port: TIER1_REALITY_PORT,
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
      port: 10881,
      protocol: "socks",
      settings: { auth: "noauth", udp: true },
    },
  ];

  if (opts.tier2) {
    inbounds.push({
      tag: "tier2-xhttp-in",
      listen: "127.0.0.1",
      port: TIER2_XHTTP_INTERNAL_PORT,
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

  const localOutbounds: Json[] = services.map((svc) => ({
    tag: `local-${svc.name}`,
    protocol: "freedom",
    settings: { redirect: `${svc.exitLocalHost ?? "127.0.0.1"}:${svc.exitLocalPort}` },
  }));

  const tier5ReverseDialOutbounds: Json[] = Array.from({ length: TIER5_REVERSE_WORKER_COUNT }, (_, i) => {
    const idx = i + 1;
    return {
      tag: tier5ReverseDialOutboundTag(idx),
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: entryIp,
            port: TIER1_REALITY_PORT,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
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
    };
  });

  const doc = {
    log: { loglevel: "warning" },
    reverse: {
      bridges: [{ tag: "tier5-reverse-tunnel", domain: BACKBONE_TIER5_REVERSE_DOMAIN }],
    },
    inbounds,
    outbounds: [
      ...localOutbounds,
      ...tier5ReverseDialOutbounds,
      {
        tag: "direct",
        protocol: "freedom",
        settings: { domainStrategy: "UseIPv4" },
      },
      {
        tag: "block",
        protocol: "blackhole",
        settings: {},
      },
    ],
    routing: {
      domainStrategy: "AsIs",
      balancers: [
        {
          tag: "tier5-reverse-balancer",
          selector: [...TIER5_REVERSE_DIAL_OUTBOUND_TAGS],
          strategy: { type: "random" },
        },
      ],
      rules: [
        { type: "field", inboundTag: ["ru-hub"], outboundTag: "direct" },
        {
          type: "field",
          inboundTag: ["tier5-reverse-tunnel"],
          domain: [`full:${BACKBONE_TIER5_REVERSE_DOMAIN}`],
          balancerTag: "tier5-reverse-balancer",
        },
        ...services.map((svc) => ({
          type: "field",
          inboundTag: backboneInboundTags,
          port: svc.exitLocalPort,
          outboundTag: `local-${svc.name}`,
        })),
        {
          type: "field",
          inboundTag: backboneInboundTags,
          outboundTag: "direct",
        },
      ],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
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

export function renderExitTier2NginxVhost(plan: Tier2TlsPlan): string {
  return `# vpn-manager backbone tier2 (XHTTP TLS behind nginx)
server {
  listen ${TIER2_XHTTP_TLS_PORT} ssl http2;
  listen [::]:${TIER2_XHTTP_TLS_PORT} ssl http2;
  server_name ${plan.domain};
  ssl_certificate ${plan.certPath};
  ssl_certificate_key ${plan.keyPath};
  location /cdn-cgi/trace {
    proxy_http_version 1.1;
    proxy_pass http://127.0.0.1:${TIER2_XHTTP_INTERNAL_PORT};
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
`;
}