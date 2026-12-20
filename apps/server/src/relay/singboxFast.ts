import type { BackboneStack, RelayBackboneParams, RelayPairConfig, RelayPairSecrets } from "./types";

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

  const dns: Json = {
    servers: [
      { tag: "local", address: "udp://1.1.1.1", detour: "wg-fra" },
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
  if (secrets.entryHy2FastInbound) {
    inbounds.push(secrets.entryHy2FastInbound);
  }
  const routeFinal = adopt?.entryRouteFinal ?? "direct-wan";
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
  ];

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
): string {
  return JSON.stringify(entryFastJson(config, secrets, backbone, lists), null, 2) + "\n";
}