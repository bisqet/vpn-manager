import { withDefaultRelayConfig } from "./defaults";
import { generateSs2022Password } from "./keys";
import { mergeConfigAdoption } from "./liveImportMerge";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Synthetic but realistic hand-built pair (TEST-NET-3 only). */
export function buildAdoptExistingPairFixture(): {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  entryFiles: Record<string, string>;
  exitFiles: Record<string, string>;
  dockerProbeStdout: string;
} {
  const token = "a".repeat(24);
  const syncKey = "synckey1234567890123456";
  const obfsA = "obfs-password-alpha";
  const obfsB = "obfs-password-beta";
  const psk = "psk-shared-key-base64padding==";
  const hy2Inbound = {
    type: "hysteria2",
    tag: "hy2-fast",
    listen: "::",
    listen_port: 24443,
    obfs: { type: "salamander", password: obfsA },
    users: [{ name: "user-alpha", password: "hy2-user-pass-alpha" }],
    tls: {
      enabled: true,
      certificate_path: "/etc/letsencrypt/live/203.0.113.10/fullchain.pem",
      key_path: "/etc/letsencrypt/live/203.0.113.10/privkey.pem",
    },
  };

  const secrets: RelayPairSecrets = {
    ratholeToken: token,
    noisePrivateKeyB64: "noisePrivKeyBase64==",
    noisePublicKeyB64: "noisePubKeyB64==",
    wgEntryPrivateKeyB64: "wgEntryPriv==",
    wgEntryPublicKeyB64: "wgEntryPub==",
    wgExitPrivateKeyB64: "wgExitPriv==",
    wgExitPublicKeyB64: "wgExitPub==",
    wgPresharedKeyB64: psk,
    ssRuexitPassword: generateSs2022Password(),
    subscriptionSyncKey: syncKey,
    hy2ObfsPassword: obfsA,
    hy2ObfsPasswordB: obfsB,
    hy2EntryUserPasswords: { "user-alpha": "hy2-user-pass-alpha" },
    tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
    tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
    entryHy2FastInbound: hy2Inbound,
  };

  const subsUsers = [
    {
      name: "De-frankfurt-TEST",
      token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      emails: ["test@example.com", "test-vision2@example.com"],
      links: [Buffer.from("vless://example@203.0.113.10:9443#test", "utf8").toString("base64")],
      upload: 4096,
      download: 8192,
      total: 1073741824,
      expire: 1893456000,
      xray: {},
      singbox: {},
      clash: null,
    },
  ];

  let config = mergeConfigAdoption(
    withDefaultRelayConfig({
      name: "adopted-pair",
      entryAddresses: { ipv4: "203.0.113.10", ipv6: "2001:db8::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "203.0.113.20", ipv6: "2001:db8::20", wanInterface: "eth0", tlsName: "exit.example" },
    }),
    {
      entryRouteFinal: "wg-fra",
      defaultDomainResolver: "local",
      entryNginxSubsConfPath: "/etc/nginx/conf.d/vpn-subs.conf",
      subsUsersArrayFormat: true,
      skipGeoRefreshTimers: true,
      skipSidecarInstallScript: true,
      awgIfaceName: "awg-custom0",
      ruNftIpv4Prefixes: ["198.51.100.0/24", "203.0.113.0/24"],
      ratholeServiceNames: ["subs", "hy2", "hy2b", "h3", "awg", "tuic", "xreality", "vision", "selfsteal", "yahoo", "yahoo_slitok"],
      entryRoutingLists: {
        domainSuffixes: ["ru", "yandex.net", "vk.com"],
        geoipCidrs: ["77.75.153.0/24", "87.250.250.0/24"],
      },
      sidecarAdoptions: [
        { slot: "hy2", mode: "docker" },
        { slot: "hy2b", mode: "docker" },
        { slot: "tuic", mode: "docker" },
        { slot: "selfsteal", mode: "docker" },
        { slot: "awg", mode: "systemd" },
      ],
      panelInboundAdoptions: [
        {
          catalogTag: "relay-vision",
          existingInboundId: 1,
          existingInboundTag: "live-vision",
          port: 9443,
          kind: "vision-reality-tcp",
        },
      ],
      panelCatalog: [
        {
          tag: "relay-vision",
          port: 9443,
          remark: "vpnmgr-vision",
          kind: "vision-reality-tcp",
          adoptInboundId: 1,
          adoptInboundTag: "live-vision",
        },
      ],
    },
  );

  const draftEntry = renderEntryRelayFiles(config, secrets).files;
  const fastDoc = {
    log: { level: "info" },
    inbounds: [
      { type: "shadowsocks", tag: "ss-ruexit", listen: "10.67.67.1", listen_port: 10880, network: ["tcp", "udp"] },
      hy2Inbound,
    ],
    endpoints: [
      {
        type: "wireguard",
        tag: "wg-fra",
        listen: "::",
        listen_port: config.backbone!.wireguardPort,
        private_key: secrets.wgEntryPrivateKeyB64,
        peers: [
          {
            public_key: secrets.wgExitPublicKeyB64,
            allowed_ips: ["0.0.0.0/0", "::/0"],
            pre_shared_key: psk,
          },
        ],
      },
    ],
    dns: {
      servers: [
        { tag: "local", address: "udp://1.1.1.1", detour: "wg-fra" },
        { tag: "yandex", address: "udp://77.88.8.8" },
      ],
    },
    outbounds: [{ type: "direct", tag: "direct-wan" }],
    route: {
      rules: [{ inbound: "ss-ruexit", outbound: "ru-exit-direct" }],
      final: "wg-fra",
      default_domain_resolver: "yandex",
    },
  } as {
    route: Record<string, unknown> & { rules: unknown[]; final: string };
    dns: Record<string, unknown>;
    outbounds: unknown[];
    inbounds: Record<string, unknown>[];
  };
  const inbounds = fastDoc.inbounds as Record<string, unknown>[];
  const ssIdx = inbounds.findIndex((i) => i.tag === "ss-ruexit");
  const hy2Idx = inbounds.findIndex((i) => i.tag === "hy2-fast");
  if (ssIdx >= 0 && hy2Idx >= 0 && ssIdx > hy2Idx) {
    const [ss] = inbounds.splice(ssIdx, 1);
    inbounds.unshift(ss!);
  }
  const entryHy2Obfs = "entry-hy2-fast-obfs-not-exit-sidecar";
  for (const ib of inbounds) {
    if (ib.tag === "ss-ruexit") ib.network = ["tcp", "udp"];
    if (ib.tag === "hy2-fast") {
      ib.obfs = { type: "salamander", password: entryHy2Obfs };
    }
  }
  const liveFastJson = `${JSON.stringify(fastDoc, null, 2)}\n`;
  secrets.entryFastJsonSnapshot = liveFastJson;

  const liveFastCheck = `#!/bin/bash
set -euo pipefail
# adopted hand-built: wait for sing-box UDP bind with ss
port="${config.backbone!.wireguardPort}"
for i in $(seq 1 8); do
  ss -ulnp | grep -qE ":$port " && exit 0
  sleep 1
done
exit 1
`;

  const entrySyncService = `[Unit]
Description=vpn-subs sync (adopted)
After=network-online.target vpn-relay.service
Wants=network-online.target vpn-relay.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/vpn-subs-sync
`;
  const entrySyncTimer = `[Unit]
Description=vpn-subs sync timer (adopted)

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
`;

  const liveFw = `#!/bin/bash
# adopted operator header

iptables -A FORWARD -j ACCEPT
`;
  const { rules, ...routeMeta } = fastDoc.route;
  const ruNftPrefixes = Array.from({ length: 24 }, (_, i) => `203.0.113.${i}/32`);
  const ruexitNft = `delete table ip ruexit_awg
table ip live_ruexit_awg {
  set ru4 { type ipv4_addr; flags interval; elements { ${ruNftPrefixes.join(", ")} } }
  chain prerouting {
    type nat hook prerouting priority -110; policy accept;
    iifname "awg-custom0" ip daddr @ru4 meta l4proto tcp redirect to :10882
  }
}
`;
  const vpnRuexitFwUnit = `[Unit]
Description=vpn ruexit firewall (adopted)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/vpn-ruexit-fw.sh
[Install]
WantedBy=multi-user.target
`;
  config = mergeConfigAdoption(config, {
    ruexitAwgNftSnapshot: ruexitNft,
    vpnRuexitFwServiceSnapshot: vpnRuexitFwUnit,
    skipGeoRefreshTimers: true,
    skipSidecarInstallScript: true,
    skipExitSubsPipeline: true,
  });
  const draftExit = renderExitRelayFiles(config, secrets).files;
  const legacyExitFastNat = `#!/bin/bash
set -euo pipefail
exit 0
`;
  config = mergeConfigAdoption(config, {
    entryFastRouteRules: rules as Record<string, unknown>[],
    entryFastRouteMeta: { ...routeMeta, default_domain_resolver: "yandex" },
    entryFastDns: fastDoc.dns,
    entryFastOutbounds: fastDoc.outbounds as Record<string, unknown>[],
    entryRouteFinal: fastDoc.route.final,
    subsUsersJsonSnapshot: JSON.stringify(subsUsers, null, 2) + "\n",
    ruexitAwgNftSnapshot: ruexitNft,
    vpnRuexitFwServiceSnapshot: vpnRuexitFwUnit,
    entryVpnSubsPromoteSnapshot: draftEntry["/usr/local/bin/vpn-subs-promote"]!,
    entryVpnSubsSyncSnapshot: draftEntry["/usr/local/bin/vpn-subs-sync"]!,
    entryVpnSubsHttpServiceSnapshot: draftEntry["/etc/systemd/system/vpn-subs-http.service"]!,
    entryVpnSubsSyncServiceSnapshot: entrySyncService,
    entryVpnSubsSyncTimerSnapshot: entrySyncTimer,
    entryVpnFastCheckScriptSnapshot: liveFastCheck,
    entryNginxSubsConfSnapshot: draftEntry["/etc/nginx/conf.d/vpn-subs.conf"]!,
    entryVpnSubsServerPySnapshot: draftEntry["/usr/local/lib/vpn-subs/server.py"]!,
    entryVpnRelayFwScriptSnapshot: liveFw,
    skipExitSubsPipeline: true,
    exitVpnBackboneWatchScriptSnapshot: draftExit["/usr/local/sbin/vpn-backbone-watch.sh"]!,
    exitVpnFastNatScriptSnapshot: legacyExitFastNat,
    exitVpnRuexitFwScriptSnapshot: draftExit["/usr/local/sbin/vpn-ruexit-fw.sh"]!,
  });

  const entryRendered = renderEntryRelayFiles(config, secrets).files;
  const entryFiles = {
    ...entryRendered,
    "/etc/vpn-relay/fast.json": liveFastJson,
    "/usr/local/sbin/vpn-fast-check.sh": liveFastCheck,
    "/etc/systemd/system/vpn-subs-sync.service": entrySyncService,
    "/etc/systemd/system/vpn-subs-sync.timer": entrySyncTimer,
    "/etc/nginx/conf.d/vpn-subs.conf": entryRendered["/etc/nginx/conf.d/vpn-subs.conf"]!,
    "/usr/local/lib/vpn-subs/server.py": entryRendered["/usr/local/lib/vpn-subs/server.py"]!,
    "/usr/local/sbin/vpn-relay-fw.sh": liveFw,
  };
  const exitFiles = {
    ...renderExitRelayFiles(config, secrets).files,
    "/etc/vpn-relay/ruexit-awg.nft": ruexitNft,
    "/etc/systemd/system/vpn-ruexit-fw.service": vpnRuexitFwUnit,
    "/root/vpn-subs/subs-users.json": JSON.stringify(subsUsers, null, 2) + "\n",
  };

  const dockerProbeStdout = JSON.stringify({
    containers: [
      { name: "3x-ui", image: "ghcr.io/example/3x-ui:latest" },
      { name: "test-selfsteal-caddy", image: "caddy:2" },
    ],
    sidecar: {
      hy2: {
        mode: "docker",
        configPath: "/root/test-hy2/config.yaml",
        config: `listen: :443\nobfs:\n  type: salamander\n  password: ${obfsA}\n`,
      },
      hy2b: {
        mode: "docker",
        configPath: "/root/test-hy2-b/config.yaml",
        config: `listen: :16443\nobfs:\n  type: salamander\n  password: ${obfsB}\n`,
      },
      tuic: {
        mode: "docker",
        configPath: "/root/test-tuic/config.json",
        config: JSON.stringify({
          inbounds: [
            {
              tls: {
                certificate_path: secrets.tuicTlsCertPath,
                key_path: secrets.tuicTlsKeyPath,
              },
            },
          ],
        }),
      },
      selfsteal: { mode: "docker", container: "test-selfsteal-caddy" },
      awg: { mode: "systemd" },
    },
    ss: "udp  UNCONN 0 0 *:443 *:*\nudp  UNCONN 0 0 *:16443 *:*\ntcp  LISTEN 0 0 *:8443 *:*\n",
    awgSystemd: true,
    panel: {
      dbPath: "/root/3x-ui/db/x-ui.db",
      inbounds: [
        {
          id: 1,
          port: 9443,
          tag: "live-vision",
          remark: "vpnmgr-vision",
          protocol: "vless",
          stream_settings: JSON.stringify({ network: "tcp", security: "reality" }),
        },
      ],
      clients: [
        {
          id: 10,
          email: "test@example.com",
          enable: true,
          subId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          uuid: "11111111-2222-3333-4444-555555555555",
        },
      ],
      clientInbounds: [{ clientId: 10, inboundId: 1 }],
      error: null,
    },
    xuiContainer: "3x-ui",
  });

  return { config, secrets, entryFiles, exitFiles, dockerProbeStdout };
}