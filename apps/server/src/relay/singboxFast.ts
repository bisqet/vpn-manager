import { resolveSidecarTls } from "./relayProfileNames";
import { sidecarLockCredentials, type SidecarSubscriber } from "./relaySidecarAuth";
import { deriveRelayStatsSecret, RELAY_STATS_PORTS } from "./relayStatsConfig";
import type { BackboneStack, RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";

export const ENTRY_HY2_FAST_PORT = 24443;
/** Rathole fast-path SS on classic exits only; never collides with tiered Xray `ru-hub` on the same host. */
export const FAST_EXIT_SS_PORT = 10881;

/**
 * On IPv4-only RU entry servers with managed hy2-fast-in, raw WireGuard UDP
 * handshake responses (92 bytes) are frequently dropped by Russian TSPU DPI.
 * Tunnel hy2-fast-in traffic through Shadowsocks-2022 over rathole's Noise-TCP
 * backbone (127.0.0.1:10881 -> exit ss-fast-exit -> direct) instead.
 */
export function usesRatholeFastExit(config: RelayPairConfig): boolean {
  if (usesXrayTieredBackbone(config)) return false;
  if (config.adoption || process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true) {
    return false;
  }
  return !config.entryAddresses.ipv6?.trim() && resolveSidecarTls(config).fastRuEnabled;
}

/** Build managed sing-box Hysteria2 fast-ru inbound on RU entry (:24443) when verified TLS is configured. */
export function buildManagedEntryHy2FastInbound(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  subscribers: SidecarSubscriber[] = [],
): Record<string, unknown> | null {
  if (config.adoption || process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true) {
    return null;
  }
  const tls = resolveSidecarTls(config);
  const obfs = secrets.hy2ObfsPassword?.trim();
  if (!tls.fastRuEnabled || !tls.entryCertPath || !tls.entryKeyPath || !obfs) {
    return null;
  }
  let users = subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({ name: s.token, password: `${s.token}:${s.token}` }));
  if (users.length === 0) {
    const lock = sidecarLockCredentials(secrets.subscriptionSyncKey);
    users = [{ name: lock.hy2User, password: `${lock.hy2User}:${lock.hy2Pass}` }];
  }
  return {
    type: "hysteria2",
    tag: "hy2-fast-in",
    listen: "::",
    listen_port: ENTRY_HY2_FAST_PORT,
    obfs: { type: "salamander", password: obfs },
    users,
    tls: {
      enabled: true,
      server_name: tls.hy2Sni,
      alpn: ["h3"],
      certificate_path: tls.entryCertPath,
      key_path: tls.entryKeyPath,
    },
  };
}

type Json = Record<string, unknown>;

function exitFastJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
  stack: BackboneStack,
): Json {
  const entryPeerHost = stack === "v6" ? config.entryAddresses.ipv6 : config.entryAddresses.ipv4;
  if (!entryPeerHost) {
    throw new Error(`missing entry ${stack} address for exit fast.json`);
  }
  return {
    log: { level: "info", timestamp: true },
    endpoints: [
      {
        type: "wireguard",
        tag: "wg-ru",
        system: true,
        name: "fast0",
        mtu: backbone.mtu,
        address: [backbone.exitWgAddress],
        private_key: secrets.wgExitPrivateKeyB64,
        listen_port: backbone.wireguardPort,
        peers: [
          {
            address: entryPeerHost,
            port: backbone.wireguardPort,
            public_key: secrets.wgEntryPublicKeyB64,
            ...(secrets.wgPresharedKeyB64 ? { pre_shared_key: secrets.wgPresharedKeyB64 } : {}),
            allowed_ips: [backbone.entryWgAddress.replace(/\/\d+$/, "/32")],
            persistent_keepalive_interval: 15,
          },
        ],
      },
    ],
    ...(usesRatholeFastExit(config)
      ? {
          inbounds: [
            {
              type: "shadowsocks",
              tag: "ss-fast-exit",
              listen: "127.0.0.1",
              listen_port: FAST_EXIT_SS_PORT,
              method: "2022-blake3-aes-128-gcm",
              password: secrets.ssRuexitPassword,
            },
          ],
        }
      : {}),
    outbounds: [{ type: "direct", tag: "direct" }],
    route: { final: "direct" },
  };
}

export type EntryRoutingLists = {
  domainSuffixes: string[];
  geoipCidrs: string[];
};

/** Minimal lists for tests; production refresh merges MetaCubeX exports into these files. */
export const MINIMAL_ENTRY_ROUTING_LISTS: EntryRoutingLists = {
  domainSuffixes: ["ru", "su", "xn--p1ai", "yandex.net", "vk.com"],
  geoipCidrs: ["77.75.153.0/24"],
};

function entryRouteRules(
  lists: EntryRoutingLists,
  entryWgAddress: string,
  ssRuexitPort: number,
): unknown[] {
  const rules: unknown[] = [];
  rules.push({
    inbound: "ss-ruexit",
    outbound: "ru-exit-direct",
  });
  if (lists.domainSuffixes.length > 0) {
    rules.push({
      domain_suffix: lists.domainSuffixes,
      outbound: "ru-exit-direct",
    });
  }
  if (lists.geoipCidrs.length > 0) {
    rules.push({
      ip_cidr: lists.geoipCidrs,
      outbound: "ru-exit-direct",
    });
  }
  const entryWgHost = entryWgAddress.replace(/\/\d+$/, "/32");
  rules.push({
    inbound: "wg-fra",
    ip_cidr: [entryWgHost],
    outbound: "direct-local",
  });
  rules.push({
    inbound: "wg-fra",
    ip_cidr: ["127.0.0.1/32"],
    port: [ssRuexitPort],
    outbound: "direct-lo",
  });
  rules.push({ action: "sniff" });
  rules.push({
    inbound: "wg-fra",
    action: "reject",
  });
  return rules;
}

function entryFastJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
  lists: EntryRoutingLists,
  subscribers: SidecarSubscriber[] = [],
): Json {
  const userspace = config.entryUserspaceWireguard;
  const adopt = config.adoption;

  if (adopt?.entryFastRouteRules?.length && adopt.entryFastOutbounds?.length && adopt.entryFastDns) {
    const dns = { ...adopt.entryFastDns } as Json;
    const inbounds: unknown[] = [
      {
        type: "shadowsocks",
        tag: "ss-ruexit",
        listen: backbone.ruExitListen,
        listen_port: backbone.ssRuexitPort,
        method: "2022-blake3-aes-128-gcm",
        password: secrets.ssRuexitPassword,
      },
    ];
    if (secrets.entryHy2FastInbound) {
      inbounds.push(secrets.entryHy2FastInbound);
    }
    return {
      log: { level: "info", timestamp: true },
      dns,
      endpoints: [
        {
          type: "wireguard",
          tag: "wg-fra",
          system: !userspace,
          name: "fast0",
          mtu: backbone.mtu,
          address: [backbone.entryWgAddress],
          private_key: secrets.wgEntryPrivateKeyB64,
          listen_port: backbone.wireguardPort,
          udp_timeout: "5m",
          peers: [
            {
              public_key: secrets.wgExitPublicKeyB64,
              ...(secrets.wgPresharedKeyB64 ? { pre_shared_key: secrets.wgPresharedKeyB64 } : {}),
              allowed_ips: ["0.0.0.0/0"],
            },
          ],
        },
      ],
      inbounds,
      outbounds: adopt.entryFastOutbounds,
      route: {
        ...(adopt.entryFastRouteMeta ?? {}),
        rules: adopt.entryFastRouteRules,
        final:
          adopt.entryRouteFinal ??
          (typeof adopt.entryFastRouteMeta?.final === "string" ? adopt.entryFastRouteMeta.final : "direct"),
        auto_detect_interface:
          adopt.entryFastRouteMeta?.auto_detect_interface ?? false,
        default_interface:
          config.entryAddresses.wanInterface ??
          (typeof adopt.entryFastRouteMeta?.default_interface === "string"
            ? adopt.entryFastRouteMeta.default_interface
            : "eth0"),
      },
    };
  }

  const useRatholeFast = usesRatholeFastExit(config);
  const fastDetour = useRatholeFast ? "ss-fast-exit" : "wg-fra";
  const dns: Json = {
    servers: [
      { tag: "local", address: "udp://1.1.1.1", detour: fastDetour },
      { tag: "yandex", address: "udp://77.88.8.8" },
    ],
    strategy: "ipv4_only",
    final: "local",
  };
  if (adopt?.defaultDomainResolver) {
    dns.default_domain_resolver = adopt.defaultDomainResolver;
  }
  const inbounds: unknown[] = [
    {
      type: "shadowsocks",
      tag: "ss-ruexit",
      listen: backbone.ruExitListen,
      listen_port: backbone.ssRuexitPort,
      method: "2022-blake3-aes-128-gcm",
      password: secrets.ssRuexitPassword,
    },
  ];
  let entryHy2FastInbound: Record<string, unknown> | null = null;
  if (secrets.entryHy2FastInbound) {
    inbounds.push(secrets.entryHy2FastInbound);
    entryHy2FastInbound = secrets.entryHy2FastInbound as Record<string, unknown>;
  } else {
    const managedFast = buildManagedEntryHy2FastInbound(config, secrets, subscribers);
    if (managedFast) {
      inbounds.push(managedFast);
      entryHy2FastInbound = managedFast;
    }
  }
  const entryHy2FastUsers: string[] = [];
  if (entryHy2FastInbound && Array.isArray(entryHy2FastInbound.users)) {
    for (const u of entryHy2FastInbound.users) {
      if (u && typeof u === "object" && typeof (u as { name?: unknown }).name === "string") {
        const name = (u as { name: string }).name.trim();
        if (name) entryHy2FastUsers.push(name);
      }
    }
  }
  const dockerMode = process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true;
  const entryExperimental =
    entryHy2FastInbound && !dockerMode && secrets.subscriptionSyncKey
      ? {
          clash_api: {
            external_controller: `127.0.0.1:${RELAY_STATS_PORTS.singboxEntryFast}`,
            secret: deriveRelayStatsSecret(secrets.subscriptionSyncKey),
          },
          v2ray_api: {
            listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxEntryFastV2ray}`,
            stats: {
              enabled: true,
              users: entryHy2FastUsers,
            },
          },
        }
      : undefined;
  const routeFinal = adopt?.entryRouteFinal ?? (useRatholeFast ? "ss-fast-exit" : userspace ? "wg-fra" : "direct-wan");
  const outbounds: unknown[] = [
    {
      type: "direct",
      tag: "direct-wan",
      bind_interface: userspace ? undefined : "fast0",
    },
    { type: "direct", tag: "direct-local" },
    {
      type: "direct",
      tag: "direct-lo",
      bind_interface: "lo",
      override_address: "127.0.0.1",
    },
    {
      type: "direct",
      tag: "ru-exit-direct",
      domain_resolver: adopt?.defaultDomainResolver === "yandex" ? "yandex" : undefined,
    },
    ...(useRatholeFast
      ? [
          {
            type: "shadowsocks",
            tag: "ss-fast-exit",
            server: "127.0.0.1",
            server_port: FAST_EXIT_SS_PORT,
            method: "2022-blake3-aes-128-gcm",
            password: secrets.ssRuexitPassword,
            udp_over_tcp: true,
          },
        ]
      : []),
  ];

  return {
    log: { level: "info", timestamp: true },
    ...(entryExperimental ? { experimental: entryExperimental } : {}),
    dns,
    endpoints: [
      {
        type: "wireguard",
        tag: "wg-fra",
        system: !userspace,
        name: "fast0",
        mtu: backbone.mtu,
        address: [backbone.entryWgAddress],
        private_key: secrets.wgEntryPrivateKeyB64,
        listen_port: backbone.wireguardPort,
        udp_timeout: "5m",
        peers: [
          {
            public_key: secrets.wgExitPublicKeyB64,
            ...(config.exitAddresses.ipv4?.trim()
              ? { address: config.exitAddresses.ipv4.trim(), port: backbone.wireguardPort }
              : {}),
            ...(secrets.wgPresharedKeyB64 ? { pre_shared_key: secrets.wgPresharedKeyB64 } : {}),
            allowed_ips: ["0.0.0.0/0"],
            persistent_keepalive_interval: 15,
          },
        ],
      },
    ],
    inbounds,
    outbounds,
    route: {
      rules: entryRouteRules(lists, backbone.entryWgAddress, backbone.ssRuexitPort),
      final: routeFinal,
      auto_detect_interface: false,
      default_interface: config.entryAddresses.wanInterface ?? "eth0",
      ...(adopt?.defaultDomainResolver ? { default_domain_resolver: adopt.defaultDomainResolver } : {}),
    },
  };
}

export function renderExitFastJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
  stack: BackboneStack,
): string {
  return JSON.stringify(exitFastJson(config, secrets, backbone, stack), null, 2) + "\n";
}

export function renderEntryFastJson(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  backbone: RelayBackboneParams,
  lists: EntryRoutingLists = MINIMAL_ENTRY_ROUTING_LISTS,
  subscribers: SidecarSubscriber[] = [],
): string {
  return JSON.stringify(entryFastJson(config, secrets, backbone, lists, subscribers), null, 2) + "\n";
}