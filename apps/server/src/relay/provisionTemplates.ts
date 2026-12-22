import { renderGeoRefreshScript, renderGeoRefreshServiceUnit, renderGeoRefreshTimerUnit } from "./geoListRefresh";
import { isSidecarPathSkipped, nginxSubsPathsForConfig } from "./liveImportMerge";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  EXIT_XRAY_CONFIG_PATH,
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
  renderVlessVisionSingboxConfig,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
} from "./relaySidecarAuth";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import { RU_HUB_SOCKS_PORT } from "./xrayTieredBackbone/constants";
import {
  renderExitSubsBuildScript,
  renderExitSubsHttpServerPy,
  renderExitSubsPromoteScript,
  renderExitSubsUsersJson,
} from "./relaySubsExitSync";
import { requireHy2ObfsSecrets, requireTuicTlsPaths } from "./relayRenderGuards";
import { renderSubscriptionServerPy } from "./subscriptionServerPy";
import { appendCdnFallbackExitFiles } from "./cdnFallback/render";
import { deriveRelayStatsSecret, RELAY_STATS_PORTS } from "./relayStatsConfig";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

const SYSTEMD = "/etc/systemd/system";

function entryNginxSubsVhost(config: RelayPairConfig): string {
  const httpsPort = config.reserved?.subscriptionHttpsPort ?? 8443;
  const ip = config.entryAddresses.ipv4;
  return `# vpn-manager — does not modify :80/:443 sites
server {
  listen ${httpsPort} ssl http2;
  listen [::]:${httpsPort} ssl http2;
  server_name _;
  access_log off;
  server_tokens off;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_certificate /etc/letsencrypt/live/${ip}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${ip}/privkey.pem;
  location /sub/ {
    limit_except GET HEAD { deny all; }
    proxy_pass http://127.0.0.1:8790;
    proxy_set_header Host $host;
  }
  location / { return 404; }
}
`;
}

function renderEntrySubsSyncScript(config: RelayPairConfig): string {
  const e2eHost =
    config.adoption?.subsSyncE2eBundleHost ??
    (config.relayE2eDockerMode ? config.exitAddresses.ipv4 : null);
  const hostLine = e2eHost
    ? `BUNDLE_HOST='${e2eHost}'`
    : "BUNDLE_HOST=127.0.0.1";
  return `#!/bin/bash
set -euo pipefail
KEY=$(cat /etc/vpn-subs/synckey)
${hostLine}
curl -fsSL "http://\${BUNDLE_HOST}:8445/$KEY/bundle.tar.gz" | tar -xzf - -C /var/lib/vpn-subs/incoming
/usr/local/bin/vpn-subs-promote
`;
}

function renderRuexitAwgNft(config: RelayPairConfig): string {
  const snap = config.adoption?.ruexitAwgNftSnapshot?.trim();
  if (snap) return snap.endsWith("\n") ? snap : `${snap}\n`;
  if (config.adoption && !config.relayE2eDockerMode) {
    throw new Error("relay render: adopted exit missing ruexitAwgNftSnapshot (re-import pair)");
  }
  const iface = config.adoption?.awgIfaceName ?? "awg0";
  const prefixes = config.adoption?.ruNftIpv4Prefixes ?? ["198.51.100.0/24"];
  const elements = prefixes.join(", ");
  return `table ip ruexit_awg {
  set ru4 { type ipv4_addr; flags interval; elements { ${elements} } }
  chain prerouting {
    type nat hook prerouting priority -110; policy accept;
    iifname "${iface}" ip daddr @ru4 meta l4proto tcp redirect to :10882
  }
}
`;
}

function renderRuexitFwScript(config: RelayPairConfig): string {
  const snap = config.adoption?.exitVpnRuexitFwScriptSnapshot?.trim();
  if (snap) return snap.endsWith("\n") ? snap : `${snap}\n`;
  const iface = config.adoption?.awgIfaceName ?? "awg0";
  return `#!/bin/bash
set -euo pipefail
iptables -C INPUT -p tcp --dport 10882 ! -i ${iface} -j DROP 2>/dev/null || \\
  iptables -I INPUT 1 -p tcp --dport 10882 ! -i ${iface} -j DROP
ip6tables -C INPUT -p tcp --dport 10882 -j DROP 2>/dev/null || \\
  ip6tables -I INPUT 1 -p tcp --dport 10882 -j DROP
nft -f /etc/vpn-relay/ruexit-awg.nft
`;
}

function systemdUnitAfterNetwork(name: string, body: string): string {
  return `[Unit]
Description=${name}
After=network-online.target
Wants=network-online.target

${body.trim()}
`;
}

export function renderEntryProvisionExtras(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Record<string, string> {
  const nginxPath = nginxSubsPathsForConfig(config)[0]!;
  const files: Record<string, string> = {
    [nginxPath]:
      config.adoption?.entryNginxSubsConfSnapshot?.trim() ?? entryNginxSubsVhost(config),
    "/usr/local/lib/vpn-subs/server.py":
      config.adoption?.entryVpnSubsServerPySnapshot?.trim() ?? renderSubscriptionServerPy(),
    "/usr/local/bin/vpn-subs-sync":
      config.adoption?.entryVpnSubsSyncSnapshot?.trim() ?? renderEntrySubsSyncScript(config),
    [`${SYSTEMD}/vpn-subs-http.service`]:
      config.adoption?.entryVpnSubsHttpServiceSnapshot?.trim() ??
      systemdUnitAfterNetwork(
        "vpn-subs HTTP",
        `[Service]
Type=simple
DynamicUser=yes
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/vpn-subs
ExecStart=/usr/bin/python3 /usr/local/lib/vpn-subs/server.py
Restart=always
[Install]
WantedBy=multi-user.target
`,
      ),
    [`${SYSTEMD}/vpn-subs-sync.timer`]:
      config.adoption?.entryVpnSubsSyncTimerSnapshot?.trim() ??
      `[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
`,
    [`${SYSTEMD}/vpn-subs-sync.service`]:
      config.adoption?.entryVpnSubsSyncServiceSnapshot?.trim() ??
      systemdUnitAfterNetwork(
        "vpn-subs sync",
        `[Service]
Type=oneshot
ExecStart=/usr/local/bin/vpn-subs-sync
`,
      ),
  };
  const promoteSnap = config.adoption?.entryVpnSubsPromoteSnapshot?.trim();
  if (promoteSnap) {
    files["/usr/local/bin/vpn-subs-promote"] = promoteSnap;
  } else if (!config.adoption) {
    files["/usr/local/bin/vpn-subs-promote"] = renderExitSubsPromoteScript();
  }
  if (!config.adoption?.skipGeoRefreshTimers) {
    files["/usr/local/sbin/vpn-geo-refresh-entry.sh"] = renderGeoRefreshScript("entry");
    files[`${SYSTEMD}/vpn-geo-refresh-entry.timer`] = renderGeoRefreshTimerUnit();
    files[`${SYSTEMD}/vpn-geo-refresh-entry.service`] = renderGeoRefreshServiceUnit("entry");
  }
  if (nginxPath !== "/etc/nginx/conf.d/vpn-manager-subs.conf") {
    // Adopted live nginx path — do not render a second default server file.
    delete files["/etc/nginx/conf.d/vpn-manager-subs.conf"];
  }
  return files;
}

export function renderExitProvisionExtras(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  subscribers: { token: string; disabled: boolean }[] = [],
  opts?: { skipVisionSidecar?: boolean },
): Record<string, string> {
  const tls = config.exitAddresses.tlsName ?? "example.com";
  const obfs = requireHy2ObfsSecrets(secrets, config, "hy2");
  const obfsB = requireHy2ObfsSecrets(secrets, config, "hy2b");
  const { certPath, keyPath } = requireTuicTlsPaths(secrets, config);
  const dockerMode = process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true;
  const statsSecret =
    !dockerMode && secrets.subscriptionSyncKey
      ? deriveRelayStatsSecret(secrets.subscriptionSyncKey)
      : null;

  const files: Record<string, string> = {
    "/opt/vpn-manager/test-hy2/config.yaml": renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: obfs,
      subscribers,
      ruSocksPort: RU_HUB_SOCKS_PORT,
      tlsCertPath: certPath,
      tlsKeyPath: keyPath,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? { trafficStats: { listen: `127.0.0.1:${RELAY_STATS_PORTS.hy2}`, secret: statsSecret } }
        : {}),
    }),
    "/opt/vpn-manager/test-hy2-b/config.yaml": renderHy2ServerYaml({
      listenPort: 16443,
      obfsPassword: obfsB,
      subscribers,
      ruSocksPort: RU_HUB_SOCKS_PORT,
      tlsCertPath: certPath,
      tlsKeyPath: keyPath,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? { trafficStats: { listen: `127.0.0.1:${RELAY_STATS_PORTS.hy2b}`, secret: statsSecret } }
        : {}),
    }),
    "/opt/vpn-manager/test-tuic/config.json": renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName: tls,
      certPath,
      keyPath,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? {
            clashApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxTuic}`, secret: statsSecret },
            v2rayApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxTuicV2ray}` },
          }
        : {}),
    }),
    "/opt/vpn-manager/test-selfsteal/Caddyfile": `{
  auto_https disable_redirects
  https_port 8444
}
${tls} {
  tls ${config.sidecarTls?.verified && config.sidecarTls?.domain?.trim() ? `${certPath} ${keyPath}` : "internal"}
  respond "ok" 200
}
`,
    "/etc/vpn-relay/ruexit-awg.nft": renderRuexitAwgNft(config),
    "/usr/local/sbin/vpn-ruexit-fw.sh": renderRuexitFwScript(config),
    [`${SYSTEMD}/test-hy2.service`]: systemdUnitAfterNetwork(
      "vpn-manager Hysteria2 exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/test-hy2-b.service`]: systemdUnitAfterNetwork(
      "vpn-manager Hysteria2 backup exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2-b/config.yaml
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/test-tuic.service`]: systemdUnitAfterNetwork(
      "vpn-manager TUIC sing-box exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/sing-box run -c /opt/vpn-manager/test-tuic/config.json
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/test-selfsteal-caddy.service`]: systemdUnitAfterNetwork(
      "vpn-manager selfsteal Caddy sidecar",
      `[Service]
ExecStart=/usr/local/bin/caddy run --config /opt/vpn-manager/test-selfsteal/Caddyfile
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/vpn-ruexit-fw.service`]:
      config.adoption?.vpnRuexitFwServiceSnapshot?.trim() ??
      systemdUnitAfterNetwork(
        "vpn ruexit firewall",
        `[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/vpn-ruexit-fw.sh
[Install]
WantedBy=multi-user.target
`,
      ),
    "/root/vpn-subs/subs-users.json": renderExitSubsUsersJson(config, []),
  };
  if (!config.adoption?.skipSidecarInstallScript) {
    files["/usr/local/sbin/vpn-relay-install-sidecars.sh"] = renderExitSidecarInstallScript(config);
  }
  if (!config.adoption?.skipExitSubsPipeline) {
    files["/usr/local/bin/vpn-subs-build-exit"] = renderExitSubsBuildScript();
    files["/usr/local/lib/vpn-subs/exit-bundle-http.py"] = renderExitSubsHttpServerPy(
      secrets.subscriptionSyncKey,
    );
  }
  if (!config.adoption?.skipGeoRefreshTimers) {
    files["/usr/local/sbin/vpn-geo-refresh-exit.sh"] = renderGeoRefreshScript("exit");
    files[`${SYSTEMD}/vpn-geo-refresh-exit.timer`] = renderGeoRefreshTimerUnit();
    files[`${SYSTEMD}/vpn-geo-refresh-exit.service`] = renderGeoRefreshServiceUnit("exit");
  }

  if (shouldRenderVisionSidecar(config, secrets, opts)) {
    const vision = secrets.panelRealityByTag!["relay-vision"]!;
    const tcpRel = secrets.panelRealityByTag?.["relay-tcp-reality"];
    files["/opt/vpn-manager/test-vless-vision/config.json"] = renderVlessVisionSingboxConfig({
      listenPort: 9443,
      sni: DEFAULT_VISION_REALITY_SNI,
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
      tcpReality:
        tcpRel?.privateKeyB64 && tcpRel.shortIds[0]
          ? {
              listenPort: 51468,
              sni: DEFAULT_TCP_REALITY_SNI,
              privateKeyB64: tcpRel.privateKeyB64,
              shortIds: tcpRel.shortIds,
            }
          : undefined,
      ...(statsSecret
        ? {
            clashApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxVision}`, secret: statsSecret },
            v2rayApi: { listen: `127.0.0.1:${RELAY_STATS_PORTS.singboxVisionV2ray}` },
          }
        : {}),
    });
    files[`${SYSTEMD}/test-vless-vision.service`] = systemdUnitAfterNetwork(
      "vpn-manager VLESS Reality Vision sing-box exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/sing-box run -c /opt/vpn-manager/test-vless-vision/config.json
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    );
  }

  if (shouldRenderExitXraySidecar(config, secrets, opts)) {
    files[EXIT_XRAY_CONFIG_PATH] = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath,
      keyPath,
      tlsName: tls,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
    });
    files[`${SYSTEMD}/test-xray-exit.service`] = systemdUnitAfterNetwork(
      "vpn-manager Xray multi-protocol exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/xray run -c ${EXIT_XRAY_CONFIG_PATH}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    );
  }

  appendCdnFallbackExitFiles(files, config, secrets, subscribers);

  const out: Record<string, string> = {};
  for (const [p, c] of Object.entries(files)) {
    if (!isSidecarPathSkipped(config, p)) out[p] = c;
  }
  return out;
}