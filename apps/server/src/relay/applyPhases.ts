import { RELAY_ETC_DIR } from "./defaults";
import { buildRelayApplyHealthGateScript } from "./healthProbe";
import type { RelayRenderContext } from "./relayRenderContext";
import { backboneStateDir, pairFwScriptPath } from "./relayRenderContext";
import { backboneLayout } from "./relayBackboneLayout";
import { conversionReusesLegacyTier2Vhost } from "./legacyConversion/tier2Reuse";
import { isTieredIsolatedPair } from "./isolatedRelay";
import {
  buildBackupScript,
  relayApplyPathContext,
  buildEntryBackboneWatchdogPreflightShell,
  buildOrphanUnitCleanupShell,
  buildRestartUnitsShell,
  entryRelayUnitNamesForContext,
  entryRestartUnitsForChangedPaths,
  exitRelayUnitNamesForContext,
  requireFileExistsShell,
  buildRemoveLegacyFastConfigShell,
  buildStopAndDisableLegacyVpnFastShell,
  buildStopLegacyExitVpnFastBeforeXrayShell,
  exitRestartUnitsForChangedPaths,
  systemdEnableNowShell,
} from "./relayApplyPaths";
import {
  BACKBONE_LADDER_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";
import { buildCdnNginxDeletionShell } from "./cdnFallback/nginxMerge";
import { activeCdnFallback } from "./cdnFallback/schema";
import { xrayCdnConfigPath } from "./cdnFallback/render";
import { renderRuntimeStampWriteShellForUnits } from "./relayUnitRuntimeApply";
import {
  renderPinnedXrayInstallBlock,
  relayUsesPinnedXray,
  relayXrayBinFor,
  RELAY_XRAY_VERSION,
} from "./relayXrayBinary";
import { exitSidecarConfigPath, shouldRenderVisionSidecar } from "./relaySidecarAuth";

function singBoxConsumerUnitsForContext(
  renderCtx: RelayRenderContext | undefined,
  config?: import("./types").RelayPairConfig,
  secrets?: import("./types").RelayPairSecrets,
): string[] {
  if (renderCtx && config && secrets) {
    const units = [renderCtx.exit.systemd.sidecarTuic];
    if (shouldRenderVisionSidecar(config, secrets)) units.push(renderCtx.exit.systemd.sidecarVision);
    return units;
  }
  return ["test-tuic.service", "test-vless-vision.service"];
}

export type RelayApplyPhase = {
  id: string;
  title: string;
  script: string;
};

export type CdnApplyPrereqs = {
  installXray?: boolean;
  installNginx?: boolean;
  installNftables?: boolean;
};

export type RelayApplyPhaseOpts = {
  backupStamp: string;
  backupPaths: string[];
  config?: import("./types").RelayPairConfig;
  secrets?: import("./types").RelayPairSecrets;
  /** Conversion stage apply: do not stop unrelated legacy units during backup. */
  conversionParallelStage?: boolean;
  skipSidecarInstall?: boolean;
  skipExitSubsPipeline?: boolean;
  dockerE2e?: boolean;
  changedPaths?: Set<string>;
  desiredPaths?: Set<string>;
  deletedPaths?: Set<string>;
  backboneActive?: "v4" | "v6";
  healthProbe?: { entryIpv4: string; entryIpv6?: string; controlPort: number };
  cdnPrereqs?: CdnApplyPrereqs;
  xrayTieredBackbone?: boolean;
  renderCtx?: RelayRenderContext;
  /** When set, overrides path-derived restart list (runtime-stamp filtered). */
  entryRestartUnits?: string[];
  exitRestartUnits?: string[];
  runtimeStampByUnit?: Record<string, { stampPath: string; fingerprint: string }>;
};

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

function renderConfigValidateLine(shellCmd: string, configPath: string): string {
  const q = shellQuote(configPath);
  return `if ! out=$(${shellCmd} 2>&1); then echo "invalid config ${configPath}:" >&2; printf '%s\\n' "$out" | tail -n 8 >&2; exit 1; fi`;
}

export function renderCoreBinsInstallScript(opts: {
  dockerE2e?: boolean;
  cdnPrereqs?: CdnApplyPrereqs;
  skipRathole?: boolean;
  isolatedEntry?: boolean;
  pinnedXray?: boolean;
  /** Test-only: overrides pinned Xray install destination */
  pinnedXrayBinPath?: string;
  /** systemd units to restart after sing-box binary replacement */
  singBoxConsumerUnits?: string[];
}): string {
  if (opts.dockerE2e) {
    return `set -euo pipefail
command -v rathole >/dev/null || { echo "Install rathole to /usr/local/bin/rathole first"; exit 1; }
command -v sing-box >/dev/null || { echo "Install sing-box to /usr/local/bin/sing-box first"; exit 1; }
mkdir -p ${RELAY_ETC_DIR}
`;
  }
  const wantXray = opts.cdnPrereqs?.installXray === true;
  const skipRathole = opts.skipRathole === true;
  const wantNginx = opts.cdnPrereqs?.installNginx === true;
  const wantNft = opts.cdnPrereqs?.installNftables === true;
  return `set -euo pipefail
mkdir -p ${RELAY_ETC_DIR}
if [ -f /docker/e2e-mode ]; then
  command -v rathole >/dev/null
  command -v sing-box >/dev/null
  exit 0
fi

missing_apt=""
command -v curl >/dev/null 2>&1 || missing_apt="$missing_apt curl"
command -v unzip >/dev/null 2>&1 || missing_apt="$missing_apt unzip"
command -v tar >/dev/null 2>&1 || missing_apt="$missing_apt tar"
command -v python3 >/dev/null 2>&1 || missing_apt="$missing_apt python3"
command -v openssl >/dev/null 2>&1 || missing_apt="$missing_apt openssl"
${opts.isolatedEntry ? 'command -v iptables >/dev/null 2>&1 || missing_apt="$missing_apt iptables"' : ""}
${wantNft ? 'command -v nft >/dev/null 2>&1 || missing_apt="$missing_apt nftables"' : ""}
${wantNginx ? 'command -v nginx >/dev/null 2>&1 || missing_apt="$missing_apt nginx"' : ""}
if [ -n "$missing_apt" ] && command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates $missing_apt
fi

arch=$(uname -m)
${skipRathole ? "" : `if ! command -v rathole >/dev/null 2>&1; then
  case "$arch" in
    x86_64|amd64) rh_arch="x86_64-unknown-linux-gnu" ;;
    aarch64|arm64) rh_arch="aarch64-unknown-linux-gnu" ;;
    *) echo "Unsupported arch for rathole: $arch" >&2; exit 1 ;;
  esac
  tmp="/tmp/vpnmgr-rathole.zip"
  curl -fsSL --max-time 180 -o "$tmp" "https://github.com/rathole-org/rathole/releases/download/v0.5.0/rathole-\${rh_arch}.zip"
  unzip -oj "$tmp" rathole -d /usr/local/bin
  chmod +x /usr/local/bin/rathole
  rm -f "$tmp"
fi`}

need_sb=0
if ! command -v sing-box >/dev/null 2>&1; then
  need_sb=1
else
  sb_ver_out=$(sing-box version 2>/dev/null || true)
  case "$sb_ver_out" in
    *with_v2ray_api*) ;;
    *) need_sb=1 ;;
  esac
fi
if [ "$need_sb" = "1" ]; then
  case "$arch" in
    x86_64|amd64) sb_arch="amd64" ;;
    aarch64|arm64) sb_arch="arm64" ;;
    *) echo "Unsupported arch for sing-box: $arch" >&2; exit 1 ;;
  esac
  tmp="/tmp/vpnmgr-sing-box.tar.gz"
  curl -fsSL --max-time 180 -o "$tmp" "https://github.com/bisqet/vpn-manager/releases/download/sing-box-v1.11.5-v2ray-api/sing-box-1.11.5-linux-\${sb_arch}.tar.gz"
  tar -xzf "$tmp" -C /tmp "sing-box-1.11.5-linux-\${sb_arch}/sing-box"
  install -m 0755 "/tmp/sing-box-1.11.5-linux-\${sb_arch}/sing-box" /usr/local/bin/sing-box.new
  mv -f /usr/local/bin/sing-box.new /usr/local/bin/sing-box
  rm -rf "$tmp" "/tmp/sing-box-1.11.5-linux-\${sb_arch}"
  if command -v systemctl >/dev/null 2>&1; then
    for u in ${(opts.singBoxConsumerUnits ?? ["test-tuic.service", "test-vless-vision.service"]).map((u) => `"${u}"`).join(" ")}; do
      if systemctl cat "$u" >/dev/null 2>&1; then
        systemctl restart "$u" || true
      fi
    done
  fi
fi
${
  opts.pinnedXray
    ? renderPinnedXrayInstallBlock(
        opts.pinnedXrayBinPath ? { binPath: opts.pinnedXrayBinPath } : undefined,
      )
    : wantXray
      ? `
if ! command -v xray >/dev/null 2>&1; then
  case "$arch" in
    x86_64|amd64) xr_arch="64" ;;
    aarch64|arm64) xr_arch="arm64-v8a" ;;
    *) echo "Unsupported arch for xray: $arch" >&2; exit 1 ;;
  esac
  tmp="/tmp/vpnmgr-xray.zip"
  curl -fsSL --max-time 180 -o "$tmp" "https://github.com/XTLS/Xray-core/releases/download/v${RELAY_XRAY_VERSION}/Xray-linux-\${xr_arch}.zip"
  unzip -oj "$tmp" xray -d /usr/local/bin
  chmod +x /usr/local/bin/xray
  rm -f "$tmp"
fi
`
      : ""
}
${
  opts.isolatedEntry || opts.pinnedXray
    ? `ensure_local_bin() {
  name="$1"
  if [ -x "/usr/local/bin/$name" ]; then return 0; fi
  p=$(command -v "$name" 2>/dev/null || true)
  if [ -n "$p" ] && [ -x "$p" ]; then ln -sf "$p" "/usr/local/bin/$name"; return 0; fi
  return 1
}
${opts.isolatedEntry ? `${opts.pinnedXray || !wantXray ? "" : "ensure_local_bin xray\n"}ensure_local_bin sing-box\n` : ""}${opts.pinnedXray && !opts.isolatedEntry ? "ensure_local_bin sing-box\n" : ""}`
    : ""
}${skipRathole ? "" : "command -v rathole >/dev/null\n"}
command -v sing-box >/dev/null
${wantXray && !opts.pinnedXray ? "command -v xray >/dev/null" : ""}
${wantNginx ? "command -v nginx >/dev/null" : ""}
${wantNft ? "command -v nft >/dev/null" : ""}
`;
}

function hasChanged(opts: RelayApplyPhaseOpts, matchers: (p: string) => boolean): boolean {
  if (opts.deletedPaths) {
    for (const p of opts.deletedPaths) {
      if (matchers(p)) return true;
    }
  }
  if (!opts.changedPaths || opts.changedPaths.size === 0) return true;
  for (const p of opts.changedPaths) {
    if (matchers(p)) return true;
  }
  return false;
}

function buildEntryValidateConfigsScript(opts: RelayApplyPhaseOpts): string {
  if (!opts.renderCtx || !opts.config) return "";
  const layout = backboneLayout(opts.renderCtx);
  const xrayBin = relayXrayBinFor(opts.config);
  const lines = [
    "set -euo pipefail",
    renderConfigValidateLine(
      `${shellQuote(xrayBin)} run -test -c ${shellQuote(layout.xrayConfigPath)} -c ${shellQuote(layout.xrayActiveRoutingPath)}`,
      layout.xrayConfigPath,
    ),
    renderConfigValidateLine(
      `/usr/local/bin/sing-box check -c ${shellQuote(layout.udpBridgePath)}`,
      layout.udpBridgePath,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

function buildExitValidateConfigsScript(opts: RelayApplyPhaseOpts): string {
  if (!opts.renderCtx || !opts.config) return "";
  const layout = backboneLayout(opts.renderCtx);
  const xrayBin = relayXrayBinFor(opts.config);
  const desired = opts.desiredPaths ?? new Set<string>();
  const lines = ["set -euo pipefail"];
  lines.push(
    renderConfigValidateLine(
      `${shellQuote(xrayBin)} run -test -c ${shellQuote(layout.xrayExitConfigPath)}`,
      layout.xrayExitConfigPath,
    ),
  );
  lines.push(
    renderConfigValidateLine(
      `/usr/local/bin/sing-box check -c ${shellQuote(layout.udpExitPath)}`,
      layout.udpExitPath,
    ),
  );
  const xraySidecar = exitSidecarConfigPath(opts.renderCtx, "xrayExit", "json");
  if (desired.has(xraySidecar)) {
    lines.push(
      renderConfigValidateLine(
        `${shellQuote(xrayBin)} run -test -c ${shellQuote(xraySidecar)}`,
        xraySidecar,
      ),
    );
  }
  const tuicCfg = exitSidecarConfigPath(opts.renderCtx, "tuic", "json");
  if (desired.has(tuicCfg)) {
    lines.push(
      renderConfigValidateLine(`/usr/local/bin/sing-box check -c ${shellQuote(tuicCfg)}`, tuicCfg),
    );
  }
  const visionCfg = exitSidecarConfigPath(opts.renderCtx, "vision", "json");
  if (desired.has(visionCfg)) {
    lines.push(
      renderConfigValidateLine(
        `/usr/local/bin/sing-box check -c ${shellQuote(visionCfg)}`,
        visionCfg,
      ),
    );
  }
  const cf = activeCdnFallback(opts.config);
  if (cf && !cf.skipXrayService) {
    const cdnPath = xrayCdnConfigPath(cf.serviceName);
    if (desired.has(cdnPath)) {
      lines.push(
        renderConfigValidateLine(
          `${shellQuote(xrayBin)} run -test -c ${shellQuote(cdnPath)}`,
          cdnPath,
        ),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function validateConfigsPhase(opts: RelayApplyPhaseOpts, side: "entry" | "exit"): RelayApplyPhase {
  return {
    id: "validate_configs",
    title: "Validate relay configs",
    script: side === "entry" ? buildEntryValidateConfigsScript(opts) : buildExitValidateConfigsScript(opts),
  };
}

function applyE2ePhasePatches(phases: RelayApplyPhase[]): RelayApplyPhase[] {
  const failId = process.env.RELAY_E2E_INJECT_FAIL_PHASE;
  if (!failId) return phases;
  return phases.map((phase) =>
    phase.id === failId
      ? {
          ...phase,
          script: `${phase.script}\necho "RELAY_E2E_INJECT_FAIL_PHASE=${failId}" >&2\nexit 1\n`,
        }
      : phase,
  );
}

export function buildEntryRelayApplyPhases(opts: RelayApplyPhaseOpts): RelayApplyPhase[] {
  const tieredIsolated = opts.config != null && isTieredIsolatedPair(opts.config);
  const pinnedXray = tieredIsolated && !opts.dockerE2e;
  const backupUnits = entryRelayUnitNamesForContext(opts.renderCtx);
  const orphanAfterBackup =
    opts.renderCtx && !opts.dockerE2e && !opts.conversionParallelStage
      ? buildOrphanUnitCleanupShell(backupUnits, { geoRefreshEntryTimer: true })
      : "";
  const phases: RelayApplyPhase[] = [
    {
      id: "backup",
      title: "Backup existing relay configs",
      script: `${buildBackupScript(opts.backupStamp, opts.backupPaths, backupUnits, {
        compactUnitEnablement: Boolean(opts.renderCtx),
      })}${orphanAfterBackup ? `\n${orphanAfterBackup}` : ""}`,
    },
    {
      id: "install_bins",
      title: "Ensure relay binaries are installed",
      script: renderCoreBinsInstallScript({
        dockerE2e: opts.dockerE2e,
        cdnPrereqs: opts.xrayTieredBackbone ? { installXray: true } : undefined,
        skipRathole: tieredIsolated && !opts.dockerE2e,
        isolatedEntry: tieredIsolated,
        pinnedXray,
        singBoxConsumerUnits: singBoxConsumerUnitsForContext(opts.renderCtx, opts.config, opts.secrets),
      }),
    },
  ];
  const entryBackboneJson =
    opts.renderCtx && opts.xrayTieredBackbone
      ? backboneLayout(opts.renderCtx).xrayConfigPath
      : `${RELAY_ETC_DIR}/backbone.json`;
  const entryLadderPath =
    opts.renderCtx && opts.xrayTieredBackbone
      ? backboneLayout(opts.renderCtx).ladderPath
      : BACKBONE_LADDER_PATH;
  const entryUdpBridgePath =
    opts.renderCtx && opts.xrayTieredBackbone
      ? backboneLayout(opts.renderCtx).udpBridgePath
      : `${RELAY_ETC_DIR}/backbone-udp-bridge.json`;
  if (hasChanged(opts, (p) => p.startsWith("/etc/vpn-relay/"))) {
    phases.push({
      id: "deploy_configs",
      title: "Deploy rendered configs (injected by vpn-manager)",
      script: opts.xrayTieredBackbone
        ? `set -euo pipefail
${requireFileExistsShell(entryBackboneJson)}
${requireFileExistsShell(entryLadderPath)}
${requireFileExistsShell(entryUdpBridgePath)}
${opts.renderCtx ? "" : `${buildStopAndDisableLegacyVpnFastShell()}\n${buildRemoveLegacyFastConfigShell()}`}
`
        : `set -euo pipefail
${requireFileExistsShell(`${RELAY_ETC_DIR}/rathole-server.toml`)}
${buildStopAndDisableLegacyVpnFastShell()}
${buildRemoveLegacyFastConfigShell()}
`,
    });
  }
  const entryFwScript = opts.renderCtx ? pairFwScriptPath(opts.renderCtx, "entry") : "/usr/local/sbin/vpn-relay-fw.sh";
  if (hasChanged(opts, (p) => p === "/usr/local/sbin/vpn-relay-fw.sh" || p === entryFwScript)) {
    phases.push({
      id: "firewall",
      title: "Entry backbone firewall",
      script: `set -euo pipefail
chmod +x ${entryFwScript}
${entryFwScript}
`,
    });
  }
  const entryChanged = opts.changedPaths ?? new Set<string>();
  const entryRestartUnits =
    opts.entryRestartUnits ?? entryRestartUnitsForChangedPaths(entryChanged, opts.renderCtx);
  const entryWatchdogUnit =
    opts.renderCtx && opts.xrayTieredBackbone
      ? backboneLayout(opts.renderCtx).backboneWatchdogUnit
      : "vpn-backbone-watchdog.service";
  const deferSubsSyncTimer = opts.renderCtx?.entry.systemd.entrySubsSyncTimer;
  const entryEnable = systemdEnableNowShell(entryChanged, {
    excludeUnits: deferSubsSyncTimer ? [deferSubsSyncTimer] : undefined,
    desiredPaths: opts.desiredPaths,
  });
  const entryChmodLines = [
    entryChanged.has("/usr/local/lib/vpn-backbone/watchdog.py")
      ? "chmod +x /usr/local/lib/vpn-backbone/watchdog.py"
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const dockerRealSystemd = opts.dockerE2e && process.env.RELAY_E2E_REAL_SYSTEMD === "1";
  if (opts.dockerE2e && !dockerRealSystemd) {
    if (entryRestartUnits.length > 0 || entryEnable.length > 0 || entryChmodLines.length > 0) {
      const entryRuntimeStamps = renderRuntimeStampWriteShellForUnits(
        entryRestartUnits,
        opts.runtimeStampByUnit,
      );
      phases.push({
        id: "systemd",
        title: "Activate entry relay stack (docker e2e)",
        script: `set -euo pipefail
${entryChmodLines}
if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh entry; fi
${entryRuntimeStamps}`,
      });
    }
  } else if (entryRestartUnits.length > 0 || entryEnable.length > 0 || entryChmodLines.length > 0) {
    const watchdogPreflight = entryRestartUnits.includes(entryWatchdogUnit)
      ? buildEntryBackboneWatchdogPreflightShell(opts.renderCtx)
      : "";
    if (pinnedXray && opts.renderCtx) {
      phases.push(validateConfigsPhase(opts, "entry"));
    }
    phases.push({
      id: "systemd",
      title: "Reload systemd and restart affected entry units",
      script: `set -euo pipefail
${entryChmodLines}
${opts.renderCtx ? "" : `${buildStopAndDisableLegacyVpnFastShell()}\n${buildRemoveLegacyFastConfigShell()}\n`}
systemctl daemon-reload
${entryEnable}
${buildRestartUnitsShell(entryRestartUnits, {
        daemonReload: false,
        preRestartShell: watchdogPreflight || undefined,
        runtimeStampByUnit: opts.runtimeStampByUnit,
        backboneFailoverGraceStateDir: opts.renderCtx ? backboneStateDir(opts.renderCtx) : undefined,
      })}`,
    });
    if (!opts.dockerE2e) {
      phases.push({
        id: "post_restart_health",
        title: "Verify entry health after restarts",
        script: buildRelayApplyHealthGateScript("entry", { renderCtx: opts.renderCtx }),
      });
    }
  }
  if (hasChanged(opts, (p) => p.includes("nginx") && p.endsWith(".conf"))) {
    phases.push({
      id: "nginx_validate_reload",
      title: "Validate and reload nginx",
      script: opts.dockerE2e
        ? `set -euo pipefail
if command -v nginx >/dev/null 2>&1; then nginx -t >/dev/null 2>&1 || true; fi
`
        : `set -euo pipefail
nginx -t
systemctl reload nginx
`,
    });
  }
  return applyE2ePhasePatches(phases);
}

export function buildExitRelayApplyPhases(opts: RelayApplyPhaseOpts): RelayApplyPhase[] {
  const tieredIsolated = opts.config != null && isTieredIsolatedPair(opts.config);
  const pinnedXray = tieredIsolated && !opts.dockerE2e;
  const pathCtx = relayApplyPathContext(opts.renderCtx);
  const backupUnits =
    opts.renderCtx && opts.config
      ? exitRelayUnitNamesForContext(opts.renderCtx, opts.config)
      : exitRelayUnitNamesForContext(opts.renderCtx);
  const orphanAfterBackup =
    opts.renderCtx && !opts.dockerE2e && !opts.conversionParallelStage
      ? buildOrphanUnitCleanupShell(backupUnits)
      : "";
  const phases: RelayApplyPhase[] = [
    {
      id: "backup",
      title: "Backup exit relay configs",
      script: `${buildBackupScript(opts.backupStamp, opts.backupPaths, backupUnits, {
        compactUnitEnablement: Boolean(opts.renderCtx),
      })}${orphanAfterBackup ? `\n${orphanAfterBackup}` : ""}`,
    },
    {
      id: "install_bins",
      title: tieredIsolated
        ? "Ensure xray, sing-box, and optional CDN prerequisites are installed"
        : "Ensure rathole, sing-box, and optional CDN prerequisites are installed",
      script: renderCoreBinsInstallScript({
        dockerE2e: opts.dockerE2e,
        cdnPrereqs: {
          ...(opts.cdnPrereqs ?? {}),
          ...(opts.xrayTieredBackbone ? { installXray: true } : {}),
        },
        skipRathole: tieredIsolated && !opts.dockerE2e,
        pinnedXray,
        singBoxConsumerUnits: singBoxConsumerUnitsForContext(opts.renderCtx, opts.config, opts.secrets),
      }),
    },
  ];
  if (opts.xrayTieredBackbone && !tieredIsolated && hasChanged(opts, (p) => p.includes("tier2"))) {
    phases.push({
      id: "tier2_cert",
      title: "Provision tier2 TLS (sslip.io or custom domain)",
      script: `set -euo pipefail
chmod +x ${pathCtx.tier2CertScriptPath}
${pathCtx.tier2CertScriptPath}
`,
    });
  }
  if (!opts.skipSidecarInstall) {
    phases.push({
      id: "install_sidecars",
      title: "Install hysteria2, caddy, pull AWG image",
      script: opts.dockerE2e
        ? `set -euo pipefail
command -v hysteria >/dev/null
command -v xray >/dev/null || true
mkdir -p /opt/vpn-manager/test-tuic /opt/vpn-manager/test-hy2
`
        : `set -euo pipefail
if [ ! -x ${pathCtx.sidecarInstallScriptPath} ]; then
  echo "missing ${pathCtx.sidecarInstallScriptPath} on adopted host"; exit 1
fi
chmod +x ${pathCtx.sidecarInstallScriptPath}
${pathCtx.sidecarInstallScriptPath}
chmod +x /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
`,
    });
  }
  const exitBackboneJson =
    opts.renderCtx && opts.xrayTieredBackbone
      ? backboneLayout(opts.renderCtx).xrayExitConfigPath
      : `${RELAY_ETC_DIR}/backbone.json`;
  if (hasChanged(opts, (p) => p.startsWith("/etc/vpn-relay/"))) {
    phases.push({
      id: "deploy_configs",
      title: "Deploy exit configs + activate v6 or v4",
      script: opts.xrayTieredBackbone
        ? `set -euo pipefail
${requireFileExistsShell(exitBackboneJson)}
${opts.renderCtx ? "" : `${buildStopAndDisableLegacyVpnFastShell()}\n${buildRemoveLegacyFastConfigShell()}`}
`
        : `set -euo pipefail
cur=${opts.backboneActive ?? "v6"}
if [ -f /docker/e2e-mode ]; then cur=v4; fi
if [ -f ${RELAY_ETC_DIR}/backbone.active ]; then cur=$(cat ${RELAY_ETC_DIR}/backbone.active); fi
if [ -f /docker/e2e-mode ]; then cur=v4; fi
if [ "$cur" != v4 ] && [ "$cur" != v6 ]; then cur=${opts.backboneActive ?? "v6"}; fi
if [ -f /docker/e2e-mode ]; then cur=v4; fi
${buildStopAndDisableLegacyVpnFastShell()}
${buildRemoveLegacyFastConfigShell()}
copy_if_diff() {
  src="$1" dst="$2"
  [ -f "$src" ] || return 0
  if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then cp -f "$src" "$dst"; fi
}
copy_if_diff ${RELAY_ETC_DIR}/rathole-client.$cur.toml ${RELAY_ETC_DIR}/rathole-client.toml
if [ -f ${RELAY_ETC_DIR}/backbone.active ]; then
  active=$(cat ${RELAY_ETC_DIR}/backbone.active)
  if [ "$active" != "$cur" ]; then echo "$cur" > ${RELAY_ETC_DIR}/backbone.active; fi
else
  echo "$cur" > ${RELAY_ETC_DIR}/backbone.active
fi
`,
    });
  }
  if (tieredIsolated && opts.renderCtx) {
    const exitFwScript = pairFwScriptPath(opts.renderCtx, "exit");
    const exitEtc = opts.renderCtx.exit.configDir;
    const exitDeployTouched = hasChanged(
      opts,
      (p) =>
        p === exitFwScript ||
        p.startsWith(`${exitEtc}/`) ||
        (p.includes("nginx") && p.endsWith(".conf")),
    );
    if (exitDeployTouched) {
      phases.push({
        id: "exit_firewall",
        title: "Exit backbone firewall (UFW)",
        script: `set -euo pipefail
chmod +x ${exitFwScript}
${exitFwScript}
`,
      });
    }
  }
  const exitChanged = opts.changedPaths ?? new Set<string>();
  const exitRestartUnits =
    opts.exitRestartUnits ??
    exitRestartUnitsForChangedPaths(exitChanged, {
      backboneActive: opts.backboneActive,
      xrayTieredBackbone: opts.xrayTieredBackbone,
      renderCtx: opts.renderCtx,
      config: opts.config,
      secrets: opts.secrets,
    });
  const stopLegacyExitVpnFast = opts.renderCtx ? "" : buildStopLegacyExitVpnFastBeforeXrayShell();
  const exitEnable = systemdEnableNowShell(exitChanged, {
    desiredPaths: opts.desiredPaths,
  });
  const exitChmodLines = [
    exitChanged.has("/usr/local/sbin/vpn-backbone-watch.sh")
      ? "chmod +x /usr/local/sbin/vpn-backbone-watch.sh"
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const dockerRealSystemdExit = opts.dockerE2e && process.env.RELAY_E2E_REAL_SYSTEMD === "1";
  if (opts.dockerE2e && !dockerRealSystemdExit) {
    if (exitRestartUnits.length > 0 || exitEnable.length > 0 || exitChmodLines.length > 0) {
      const exitRuntimeStamps = renderRuntimeStampWriteShellForUnits(
        exitRestartUnits,
        opts.runtimeStampByUnit,
      );
      phases.push({
        id: "systemd",
        title: "Activate exit relay stack (docker e2e)",
        script: `set -euo pipefail
${exitChmodLines}
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
  bash /docker/backbone-watch-docker.sh &
fi
${exitRuntimeStamps}`,
      });
    }
  } else if (exitRestartUnits.length > 0 || exitEnable.length > 0 || exitChmodLines.length > 0) {
    if (pinnedXray && opts.renderCtx) {
      phases.push(validateConfigsPhase(opts, "exit"));
    }
    phases.push({
      id: "systemd",
      title: "Reload systemd and restart affected exit units",
      script: `set -euo pipefail
${exitChmodLines}
${stopLegacyExitVpnFast}
${opts.renderCtx ? "" : `${buildRemoveLegacyFastConfigShell()}\n`}
systemctl daemon-reload
${exitEnable}
${buildRestartUnitsShell(exitRestartUnits, {
        daemonReload: false,
        runtimeStampByUnit: opts.runtimeStampByUnit,
      })}`,
    });
    if (!opts.dockerE2e && opts.healthProbe) {
      phases.push({
        id: "post_restart_health",
        title: "Verify exit health after restarts",
        script: buildRelayApplyHealthGateScript("exit", {
          ...opts.healthProbe,
          xrayTieredBackbone: opts.xrayTieredBackbone,
          renderCtx: opts.renderCtx,
        }),
      });
    }
  }
  const exitSubsUserTreeChanged = [...(opts.changedPaths ?? [])].some((p) =>
    p.startsWith("/root/vpn-subs/users/"),
  );
  if (!opts.skipExitSubsPipeline && !opts.renderCtx && exitSubsUserTreeChanged) {
    phases.push({
      id: "publish_subs",
      title: "Build exit subscription bundle tarball",
      script: `set -euo pipefail
if [ -x /usr/local/bin/vpn-subs-build-exit ]; then
  /usr/local/bin/vpn-subs-build-exit
fi
`,
    });
  }
  if (opts.deletedPaths && opts.deletedPaths.size > 0) {
    const delScript = buildCdnNginxDeletionShell([...opts.deletedPaths]);
    if (delScript.trim()) {
      phases.push({
        id: "cdn_nginx_delete",
        title: "Remove stale managed CDN nginx configs",
        script: delScript,
      });
    }
  }
  if (
    hasChanged(opts, (p) => p.includes("nginx") && p.endsWith(".conf")) &&
    !(opts.config && conversionReusesLegacyTier2Vhost(opts.config))
  ) {
    const desired = opts.desiredPaths;
    const staleNginxDeletes =
      desired != null
        ? [...(opts.changedPaths ?? [])]
            .filter((p) => p.includes("nginx") && p.endsWith(".conf") && !desired.has(p))
            .map((p) => `'${p.replace(/'/g, `'\\''`)}'`)
            .join(" ")
        : "";
    const isolatedNginxScript =
      staleNginxDeletes.length > 0
        ? `for f in ${staleNginxDeletes}; do rm -f "$f"; done\n`
        : "";
    const wantsNginxConf =
      desired != null && [...desired].some((p) => p.includes("nginx") && p.endsWith(".conf"));
    phases.push({
      id: "nginx_validate_reload",
      title: tieredIsolated ? "Validate and reload nginx" : "Validate and reload nginx (CDN origin)",
      script: opts.dockerE2e
        ? `set -euo pipefail
if command -v nginx >/dev/null 2>&1; then nginx -t >/dev/null 2>&1 || true; fi
`
        : tieredIsolated
          ? `set -euo pipefail
${isolatedNginxScript}if ! command -v nginx >/dev/null 2>&1; then
  if [ "${wantsNginxConf ? "1" : "0"}" = "1" ]; then
    echo "nginx is required for backbone tier2 vhost but is not installed" >&2
    exit 1
  fi
  exit 0
fi
if ! systemctl is-active --quiet nginx 2>/dev/null; then systemctl start nginx || true; fi
nginx -t
systemctl reload nginx
`
          : `set -euo pipefail
nginx -t
systemctl reload nginx
`,
    });
  }
  return applyE2ePhasePatches(phases);
}

export function buildEntryPreflightPhases(
  opts: Pick<
    RelayApplyPhaseOpts,
    "skipSidecarInstall" | "dockerE2e" | "xrayTieredBackbone" | "renderCtx" | "config"
  >,
): RelayApplyPhase[] {
  return buildEntryRelayApplyPhases({
    backupStamp: "preflight",
    backupPaths: [],
    dockerE2e: opts.dockerE2e,
    config: opts.config,
    renderCtx: opts.renderCtx,
    xrayTieredBackbone: opts.xrayTieredBackbone,
    changedPaths: new Set(["/etc/vpn-relay/rathole-server.toml"]),
  }).filter((p) => p.id === "install_bins");
}

export function buildExitPreflightPhases(
  opts: Pick<
    RelayApplyPhaseOpts,
    "skipSidecarInstall" | "skipExitSubsPipeline" | "dockerE2e" | "cdnPrereqs" | "xrayTieredBackbone" | "renderCtx" | "config"
  >,
): RelayApplyPhase[] {
  return buildExitRelayApplyPhases({
    backupStamp: "preflight",
    backupPaths: [],
    skipSidecarInstall: opts.skipSidecarInstall,
    skipExitSubsPipeline: opts.skipExitSubsPipeline,
    dockerE2e: opts.dockerE2e,
    cdnPrereqs: opts.cdnPrereqs,
    config: opts.config,
    renderCtx: opts.renderCtx,
    xrayTieredBackbone: opts.xrayTieredBackbone,
    changedPaths: new Set(["/etc/vpn-relay/rathole-client.v6.toml"]),
  }).filter((p) => p.id === "install_bins");
}

export function buildRelayTeardownScript(
  side: "entry" | "exit",
  opts?: { xrayTieredBackbone?: boolean },
): string {
  const xrayTiered = opts?.xrayTieredBackbone === true;
  const units =
    side === "entry"
      ? xrayTiered
        ? "vpn-backbone.service vpn-backbone-udp-bridge.service vpn-backbone-watchdog.service vpn-relay-fw.service vpn-subs-http.service"
        : "vpn-relay.service vpn-relay-fw.service vpn-subs-http.service"
      : xrayTiered
        ? "vpn-backbone-xray-exit.service vpn-ruexit-fw.service"
        : "vpn-relay.service vpn-backbone-watch.service vpn-ruexit-fw.service";
  return `set -euo pipefail
systemctl stop ${units} 2>/dev/null || true
systemctl disable ${units} 2>/dev/null || true
# Does not remove unrelated nginx/docker/3x-ui services
`;
}