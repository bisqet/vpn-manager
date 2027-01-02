import { renderGeoRefreshScript, renderGeoRefreshServiceUnit, renderGeoRefreshTimerUnit } from "./geoListRefresh";
import { isSidecarPathSkipped, nginxSubsPathsForConfig } from "./liveImportMerge";
import { renderTransactionalNginxSnippetApplyScript } from "./relayNginxTransactional";
import {
  exitRuexitFwScriptPath,
  exitRuexitNftPath,
  portOnSide,
  portOnSideOptional,
  sidecarInstallScriptPath,
  statsPort,
  subsBundleTunnelPort,
  subsPromoteScriptPath,
  subsSyncKeyPath,
  subsSyncScriptPath,
  configWithSyncedRatholePorts,
  type RelayRenderContext,
} from "./relayRenderContext";
import { legacyDirectRealitySni } from "./sni443/resolveSni";
import { singboxSni443AlternateRenderInput } from "./sni443/sni443ListenPorts";
import {
  EXIT_XRAY_CONFIG_PATH,
  exitSidecarConfigPath,
  exitSidecarDir,
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
  renderVlessVisionSingboxConfig,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
} from "./relaySidecarAuth";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import { RU_HUB_SOCKS_PORT } from "./xrayTieredBackbone/constants";
import { DEFAULT_RATHOLE_SERVICES } from "./defaults";
import { isIsolatedRelayPair, isTieredIsolatedPair, tieredIsolatedSkipsRuexit } from "./isolatedRelay";
import { relayXrayBinFor } from "./relayXrayBinary";

/** Dokodemo-door redirect port for awg-ru (distinct from ru-hub SOCKS 10881). */
const AWG_RU_DOKODEMO_PORT = 10882;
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

function entryNginxSubsVhost(config: RelayPairConfig, ctx?: RelayRenderContext): string {
  const httpsPort = config.reserved?.subscriptionHttpsPort ?? 8443;
  const ip = config.entryAddresses.ipv4;
  const subsPath = ctx?.entry.subsUrlPath ?? "/sub/";
  const subsBackendPort = ctx ? portOnSide(ctx, "entry", "subs") : 8790;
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
  location ${subsPath} {
    limit_except GET HEAD { deny all; }
    proxy_pass http://127.0.0.1:${subsBackendPort};
    proxy_set_header Host $host;
  }
  location / { return 404; }
}
`;
}

function subsExitBundleListenPort(config: RelayPairConfig, ctx?: RelayRenderContext): number {
  if (config.relayE2eDockerMode) {
    const legacy = (config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES).find((s) => s.name === "subs")
      ?.exitLocalPort;
    return legacy ?? 8445;
  }
  const configForSubs =
    ctx && isIsolatedRelayPair(config) ? configWithSyncedRatholePorts(ctx, config) : config;
  const fromRathole = (configForSubs.ratholeServices ?? []).find((s) => s.name === "subs")?.exitLocalPort;
  if (fromRathole != null) return fromRathole;
  return ctx ? subsBundleTunnelPort(ctx) : 8445;
}

function renderEntrySubsSyncScript(config: RelayPairConfig, ctx?: RelayRenderContext): string {
  const e2eHost =
    config.adoption?.subsSyncE2eBundleHost ??
    (config.relayE2eDockerMode ? config.exitAddresses.ipv4 : null);
  const hostLine = e2eHost
    ? `BUNDLE_HOST='${e2eHost}'`
    : "BUNDLE_HOST=127.0.0.1";
  const keyPath = ctx ? subsSyncKeyPath(ctx) : "/etc/vpn-subs/synckey";
  const subsDir = ctx?.entry.subscriptionsDir ?? "/var/lib/vpn-subs";
  const bundlePort =
    config.relayE2eDockerMode && ctx
      ? subsExitBundleListenPort(config, ctx)
      : ctx
        ? subsBundleTunnelPort(ctx)
        : 8445;
  const promotePath = subsPromoteScriptPath(ctx);
  return `#!/bin/bash
set -euo pipefail
KEY=$(cat ${keyPath})
${hostLine}
mkdir -p ${subsDir}/incoming ${subsDir}/releases
curl -fsSL "http://\${BUNDLE_HOST}:${bundlePort}/$KEY/bundle.tar.gz" | tar -xzf - -C ${subsDir}/incoming
${promotePath}
`;
}

function exitSubsUsersJsonPath(ctx?: RelayRenderContext): string {
  if (!ctx) return "/root/vpn-subs/subs-users.json";
  return `/root/vpn-subs/${ctx.pairNs}/subs-users.json`;
}

function ruHubSocksForRender(ctx?: RelayRenderContext): number {
  return ctx ? portOnSide(ctx, "exit", "bb_ru_hub_socks") : RU_HUB_SOCKS_PORT;
}

function exitPort(ctx: RelayRenderContext | undefined, purpose: string, legacy: number): number {
  return ctx ? portOnSide(ctx, "exit", purpose) : legacy;
}

function statsPortForRender(
  ctx: RelayRenderContext | undefined,
  key: Parameters<typeof statsPort>[1],
  legacy: number,
): number {
  return ctx ? statsPort(ctx, key) : legacy;
}

function renderRuexitAwgNft(config: RelayPairConfig, ctx?: RelayRenderContext): string {
  const snap = config.adoption?.ruexitAwgNftSnapshot?.trim();
  if (snap) return snap.endsWith("\n") ? snap : `${snap}\n`;
  if (config.adoption && !config.relayE2eDockerMode) {
    throw new Error("relay render: adopted exit missing ruexitAwgNftSnapshot (re-import pair)");
  }
  const iface = config.adoption?.awgIfaceName ?? "awg0";
  const prefixes = config.adoption?.ruNftIpv4Prefixes ?? ["198.51.100.0/24"];
  const elements = prefixes.join(", ");
  const table = ctx ? `ruexit_awg_${ctx.pairNs}` : "ruexit_awg";
  return `table ip ${table} {
  set ru4 { type ipv4_addr; flags interval; elements { ${elements} } }
  chain prerouting {
    type nat hook prerouting priority -110; policy accept;
    iifname "${iface}" ip daddr @ru4 meta l4proto tcp redirect to :${AWG_RU_DOKODEMO_PORT}
  }
}
`;
}

function renderRuexitFwScript(config: RelayPairConfig, ctx?: RelayRenderContext): string {
  const snap = config.adoption?.exitVpnRuexitFwScriptSnapshot?.trim();
  if (snap) return snap.endsWith("\n") ? snap : `${snap}\n`;
  const iface = config.adoption?.awgIfaceName ?? "awg0";
  const nftPath = ctx ? exitRuexitNftPath(ctx) : "/etc/vpn-relay/ruexit-awg.nft";
  return `#!/bin/bash
set -euo pipefail
iptables -C INPUT -p tcp --dport ${AWG_RU_DOKODEMO_PORT} ! -i ${iface} -j DROP 2>/dev/null || \\
  iptables -I INPUT 1 -p tcp --dport ${AWG_RU_DOKODEMO_PORT} ! -i ${iface} -j DROP
ip6tables -C INPUT -p tcp --dport ${AWG_RU_DOKODEMO_PORT} -j DROP 2>/dev/null || \\
  ip6tables -I INPUT 1 -p tcp --dport ${AWG_RU_DOKODEMO_PORT} -j DROP
nft -f ${nftPath}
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
  ctx?: RelayRenderContext,
): Record<string, string> {
  const adoptedNginxPath = nginxSubsPathsForConfig(config)[0]!;
  const nginxPath =
    config.relayE2eDockerMode && ctx
      ? `/etc/nginx/conf.d/vpn-manager-subs-${ctx.pairNs}.conf`
      : (ctx?.entry.nginxSubsSnippet ?? adoptedNginxPath);
  const subsDir = ctx?.entry.subscriptionsDir ?? "/var/lib/vpn-subs";
  const subsHttpUnit = ctx?.entry.systemd.entrySubsHttp ?? "vpn-subs-http.service";
  const subsSyncUnit = ctx?.entry.systemd.entrySubsSync ?? "vpn-subs-sync.service";
  const subsSyncTimer = ctx?.entry.systemd.entrySubsSyncTimer ?? "vpn-subs-sync.timer";
  const subsSyncScript = subsSyncScriptPath(ctx);
  const subsPromoteScript = subsPromoteScriptPath(ctx);
  const nginxVhost =
    config.adoption?.entryNginxSubsConfSnapshot?.trim() ?? entryNginxSubsVhost(config, ctx);
  const subsServerPy =
    config.adoption?.entryVpnSubsServerPySnapshot?.trim() ??
    renderSubscriptionServerPy(
      ctx
        ? {
            root: `${subsDir}/current`,
            releases: `${subsDir}/releases`,
            listenPort: portOnSide(ctx, "entry", "subs"),
            subsUrlPrefix: ctx.entry.subsUrlPath,
          }
        : undefined,
    );

  const files: Record<string, string> = {
    [nginxPath]: nginxVhost,
    "/usr/local/lib/vpn-subs/server.py": subsServerPy,
    [subsSyncScript]:
      config.adoption?.entryVpnSubsSyncSnapshot?.trim() ?? renderEntrySubsSyncScript(config, ctx),
    [`${SYSTEMD}/${subsHttpUnit}`]:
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
ReadWritePaths=${subsDir}
ExecStart=/usr/bin/python3 /usr/local/lib/vpn-subs/server.py
Restart=always
[Install]
WantedBy=multi-user.target
`,
      ),
    [`${SYSTEMD}/${subsSyncTimer}`]:
      config.adoption?.entryVpnSubsSyncTimerSnapshot?.trim() ??
      `[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
`,
    [`${SYSTEMD}/${subsSyncUnit}`]:
      config.adoption?.entryVpnSubsSyncServiceSnapshot?.trim() ??
      systemdUnitAfterNetwork(
        "vpn-subs sync",
        `[Service]
Type=oneshot
ExecStart=${subsSyncScript}
`,
      ),
  };
  const promoteSnap = config.adoption?.entryVpnSubsPromoteSnapshot?.trim();
  if (promoteSnap) {
    files[subsPromoteScript] = promoteSnap;
  } else if (!config.adoption) {
    files[subsPromoteScript] = renderExitSubsPromoteScript(
      ctx ? { subscriptionsDir: subsDir, usersJsonPath: exitSubsUsersJsonPath(ctx) } : undefined,
    );
  }
  if (!config.adoption?.skipGeoRefreshTimers) {
    files["/usr/local/sbin/vpn-geo-refresh-entry.sh"] = renderGeoRefreshScript("entry");
    files[`${SYSTEMD}/vpn-geo-refresh-entry.timer`] = renderGeoRefreshTimerUnit();
    files[`${SYSTEMD}/vpn-geo-refresh-entry.service`] = renderGeoRefreshServiceUnit("entry");
  }
  if (ctx && !config.adoption?.entryNginxSubsConfSnapshot?.trim()) {
    const applyPath = `/usr/local/sbin/vpn-nginx-subs-apply-${ctx.pairNs}.sh`;
    files[applyPath] = `#!/bin/bash\n${renderTransactionalNginxSnippetApplyScript({
      snippetPath: nginxPath,
      snippetContent: nginxVhost,
    })}`;
  }
  if (adoptedNginxPath !== "/etc/nginx/conf.d/vpn-manager-subs.conf") {
    delete files["/etc/nginx/conf.d/vpn-manager-subs.conf"];
  }
  if (ctx && nginxPath !== adoptedNginxPath) {
    delete files[adoptedNginxPath];
  }
  return files;
}

export function renderExitProvisionExtras(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  subscribers: { token: string; disabled: boolean }[] = [],
  opts?: { skipVisionSidecar?: boolean },
  ctx?: RelayRenderContext,
  skipPerPairSubs?: boolean,
): Record<string, string> {
  const tls = config.exitAddresses.tlsName ?? "example.com";
  const obfs = requireHy2ObfsSecrets(secrets, config, "hy2");
  const obfsB = requireHy2ObfsSecrets(secrets, config, "hy2b");
  const { certPath, keyPath } = requireTuicTlsPaths(secrets, config, ctx);
  const dockerMode = process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true;
  const statsSecret =
    !dockerMode && secrets.subscriptionSyncKey
      ? deriveRelayStatsSecret(secrets.subscriptionSyncKey)
      : null;

  const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
  const hy2bCfg = exitSidecarConfigPath(ctx, "hy2b", "yaml");
  const tuicCfg = exitSidecarConfigPath(ctx, "tuic", "json");
  const selfstealDir = exitSidecarDir(ctx, "selfsteal");
  const hy2Unit = ctx?.exit.systemd.sidecarHy2 ?? "test-hy2.service";
  const hy2bUnit = ctx?.exit.systemd.sidecarHy2b ?? "test-hy2-b.service";
  const tuicUnit = ctx?.exit.systemd.sidecarTuic ?? "test-tuic.service";
  const selfstealUnit = ctx?.exit.systemd.sidecarSelfsteal ?? "test-selfsteal-caddy.service";
  const ruexitFwUnit = ctx?.exit.systemd.exitRuexitFw ?? "vpn-ruexit-fw.service";
  const ruSocks = ruHubSocksForRender(ctx);
  const skipRuexit = Boolean(ctx && tieredIsolatedSkipsRuexit(config));

  const files: Record<string, string> = {
    [hy2Cfg]: renderHy2ServerYaml({
      listenPort: exitPort(ctx, "hy2", 443),
      obfsPassword: obfs,
      subscribers,
      ruSocksPort: ruSocks,
      tlsCertPath: certPath,
      tlsKeyPath: keyPath,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? {
            trafficStats: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "hy2", RELAY_STATS_PORTS.hy2)}`,
              secret: statsSecret,
            },
          }
        : {}),
    }),
    [hy2bCfg]: renderHy2ServerYaml({
      listenPort: exitPort(ctx, "hy2b", 16443),
      obfsPassword: obfsB,
      subscribers,
      ruSocksPort: ruSocks,
      tlsCertPath: certPath,
      tlsKeyPath: keyPath,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? {
            trafficStats: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "hy2b", RELAY_STATS_PORTS.hy2b)}`,
              secret: statsSecret,
            },
          }
        : {}),
    }),
    [tuicCfg]: renderTuicSingboxConfig({
      listenPort: exitPort(ctx, "tuic", 15831),
      tlsName: tls,
      certPath,
      keyPath,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "singboxTuic", RELAY_STATS_PORTS.singboxTuic)}`,
              secret: statsSecret,
            },
            v2rayApi: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "singboxTuicV2ray", RELAY_STATS_PORTS.singboxTuicV2ray)}`,
            },
          }
        : {}),
    }),
    [`${selfstealDir}/Caddyfile`]: `{
  auto_https disable_redirects
  https_port ${ctx ? (portOnSideOptional(ctx, "exit", "selfsteal_caddy") ?? 8444) : 8444}${ctx && isIsolatedRelayPair(config) ? "\n  admin off\n  default_bind 127.0.0.1" : ""}
}
${tls} {
  tls ${config.sidecarTls?.verified && config.sidecarTls?.domain?.trim() ? `${certPath} ${keyPath}` : "internal"}
  respond "ok" 200
}
`,
    [`${SYSTEMD}/${hy2Unit}`]: systemdUnitAfterNetwork(
      "vpn-manager Hysteria2 exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/hysteria server -c ${hy2Cfg}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${hy2bUnit}`]: systemdUnitAfterNetwork(
      "vpn-manager Hysteria2 backup exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/hysteria server -c ${hy2bCfg}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${tuicUnit}`]: systemdUnitAfterNetwork(
      "vpn-manager TUIC sing-box exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/sing-box run -c ${tuicCfg}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${selfstealUnit}`]: systemdUnitAfterNetwork(
      "vpn-manager selfsteal Caddy sidecar",
      `[Service]
ExecStart=/usr/local/bin/caddy run --config ${selfstealDir}/Caddyfile
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
  };
  if (!skipRuexit) {
    files[ctx ? exitRuexitNftPath(ctx) : "/etc/vpn-relay/ruexit-awg.nft"] = renderRuexitAwgNft(config, ctx);
    files[ctx ? exitRuexitFwScriptPath(ctx) : "/usr/local/sbin/vpn-ruexit-fw.sh"] = renderRuexitFwScript(
      config,
      ctx,
    );
    files[`${SYSTEMD}/${ruexitFwUnit}`] =
      config.adoption?.vpnRuexitFwServiceSnapshot?.trim() ??
      systemdUnitAfterNetwork(
        "vpn ruexit firewall",
        `[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${ctx ? exitRuexitFwScriptPath(ctx) : "/usr/local/sbin/vpn-ruexit-fw.sh"}
[Install]
WantedBy=multi-user.target
`,
      );
  }
  if (!skipPerPairSubs) {
    files[exitSubsUsersJsonPath(ctx)] = renderExitSubsUsersJson(config, []);
  }
  const installScriptPath = ctx ? sidecarInstallScriptPath(ctx) : "/usr/local/sbin/vpn-relay-install-sidecars.sh";
  if (!config.adoption?.skipSidecarInstallScript) {
    files[installScriptPath] = renderExitSidecarInstallScript(config, ctx);
  }
  if (!config.adoption?.skipExitSubsPipeline && !skipPerPairSubs) {
    files["/usr/local/bin/vpn-subs-build-exit"] = renderExitSubsBuildScript();
    files["/usr/local/lib/vpn-subs/exit-bundle-http.py"] = renderExitSubsHttpServerPy(
      secrets.subscriptionSyncKey,
      subsExitBundleListenPort(config, ctx),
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
    const visionCfg = exitSidecarConfigPath(ctx, "vision", "json");
    const visionUnit = ctx?.exit.systemd.sidecarVision ?? "test-vless-vision.service";
    files[visionCfg] = renderVlessVisionSingboxConfig({
      listenPort: exitPort(ctx, "vision", 9443),
      serverName: legacyDirectRealitySni(config, "vision"),
      privateKeyB64: vision.privateKeyB64,
      shortIds: vision.shortIds,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
      sni443Alternate: singboxSni443AlternateRenderInput(config, ctx),
      tcpReality:
        tcpRel?.privateKeyB64 && tcpRel.shortIds[0]
          ? {
              listenPort: exitPort(ctx, "yahoo", 51468),
              serverName: legacyDirectRealitySni(config, "yahoo"),
              privateKeyB64: tcpRel.privateKeyB64,
              shortIds: tcpRel.shortIds,
            }
          : undefined,
      ...(statsSecret
        ? {
            clashApi: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "singboxVision", RELAY_STATS_PORTS.singboxVision)}`,
              secret: statsSecret,
            },
            v2rayApi: {
              listen: `127.0.0.1:${statsPortForRender(ctx, "singboxVisionV2ray", RELAY_STATS_PORTS.singboxVisionV2ray)}`,
            },
          }
        : {}),
    });
    files[`${SYSTEMD}/${visionUnit}`] = systemdUnitAfterNetwork(
      "vpn-manager VLESS Reality Vision sing-box exit sidecar",
      `[Service]
ExecStart=/usr/local/bin/sing-box run -c ${visionCfg}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    );
  }

  if (shouldRenderExitXraySidecar(config, secrets, opts)) {
    const xrayCfg = ctx ? exitSidecarConfigPath(ctx, "xrayExit", "json") : EXIT_XRAY_CONFIG_PATH;
    const xrayUnit = ctx?.exit.systemd.sidecarXrayExit ?? "test-xray-exit.service";
    files[xrayCfg] = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath,
      keyPath,
      tlsName: tls,
      subscribers,
      lockSeed: secrets.subscriptionSyncKey,
      ctx,
    });
    const xrayBin = ctx && isTieredIsolatedPair(config) ? relayXrayBinFor(config) : "/usr/local/bin/xray";
    files[`${SYSTEMD}/${xrayUnit}`] = systemdUnitAfterNetwork(
      "vpn-manager Xray multi-protocol exit sidecar",
      `[Service]
ExecStart=${xrayBin} run -c ${xrayCfg}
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