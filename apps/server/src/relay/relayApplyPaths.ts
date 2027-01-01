import { MGMT_PORTAL_SERVICE_NAME } from "../vpn/mgmtTunnelConfig";
import { RELAY_ETC_DIR } from "./defaults";
import {
  BACKBONE_LADDER_PATH,
  BACKBONE_STABILITY_MODULE_PATH,
  WATCHDOG_SCRIPT_PATH,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_ACTIVE_ROUTING_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
  XRAY_BACKBONE_UDP_BRIDGE_PATH,
  XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH,
  XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";
import { relayApplyContentEqual } from "./fileDiff";
import { backboneLayout } from "./relayBackboneLayout";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import {
  exitRuexitFwScriptPath,
  exitRuexitNftPath,
  pairFwScriptPath,
  sidecarInstallScriptPath,
  sidecarReloadScriptPath,
  subsSyncScriptPath,
  tier2CertScriptPath,
  backboneStateDir,
  type RelayRenderContext,
  type RelayRenderPairIds,
} from "./relayRenderContext";
import { activeCdnFallback } from "./cdnFallback/schema";
import { conversionReusesLegacyTier2Vhost } from "./legacyConversion/tier2Reuse";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { shellSystemctlWithJournal } from "./relayApplyErrors";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { tieredIsolatedSkipsRuexit } from "./isolatedRelay";
import {
  exitSidecarUnitsExcludedFromPhaseRestart,
  isExitSidecarMainConfigPath,
  skipServiceWhenTimerAlsoChanged,
  systemdUnitFromUnitFilePath,
  unitsForChangedExitPath,
} from "./relayUnitRuntimeApply";
import { shouldRenderExitXraySidecar, shouldRenderVisionSidecar } from "./relaySidecarAuth";

const SYSTEMD_UNIT_DIR = "/etc/systemd/system";

type RelayApplyPathContext = {
  ladderPath: string;
  xrayConfigPath: string;
  xrayActiveRoutingPath: string;
  udpBridgePath: string;
  udpExitPath: string;
  backboneUnit: string;
  backboneUdpBridgeUnit: string;
  backboneUdpExitUnit: string;
  backboneWatchdogUnit: string;
  backboneWatchUnit: string;
  entryRelayUnit: string;
  exitRelayUnit: string;
  entryRelayFwUnit: string;
  exitRuexitFwUnit: string;
  entrySubsHttpUnit: string;
  entrySubsSyncTimer: string;
  entryFwScriptPath: string;
  backboneWatchScriptPath: string;
  exitRuexitFwScriptPath: string;
  sidecarInstallScriptPath: string;
  sidecarReloadScriptPath: string;
  tier2CertScriptPath: string;
};

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

export function requireFileExistsShell(path: string): string {
  const q = shellQuote(path);
  return `if [ ! -f ${q} ]; then echo "missing file: ${path}" >&2; exit 1; fi`;
}

export function relayApplyPathContext(renderCtx?: RelayRenderContext): RelayApplyPathContext {
  if (!renderCtx) {
    return {
      ladderPath: BACKBONE_LADDER_PATH,
      xrayConfigPath: XRAY_BACKBONE_CONFIG_PATH,
      xrayActiveRoutingPath: XRAY_BACKBONE_ACTIVE_ROUTING_PATH,
      udpBridgePath: XRAY_BACKBONE_UDP_BRIDGE_PATH,
      udpExitPath: XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH,
      backboneUnit: "vpn-backbone.service",
      backboneUdpBridgeUnit: "vpn-backbone-udp-bridge.service",
      backboneUdpExitUnit: XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT,
      backboneWatchdogUnit: "vpn-backbone-watchdog.service",
      backboneWatchUnit: "vpn-backbone-watch.service",
      entryRelayUnit: "vpn-relay.service",
      exitRelayUnit: "vpn-relay.service",
      entryRelayFwUnit: "vpn-relay-fw.service",
      exitRuexitFwUnit: "vpn-ruexit-fw.service",
      entrySubsHttpUnit: "vpn-subs-http.service",
      entrySubsSyncTimer: "vpn-subs-sync.timer",
      entryFwScriptPath: "/usr/local/sbin/vpn-relay-fw.sh",
      backboneWatchScriptPath: "/usr/local/sbin/vpn-backbone-watch.sh",
    exitRuexitFwScriptPath: "/usr/local/sbin/vpn-ruexit-fw.sh",
    sidecarInstallScriptPath: "/usr/local/sbin/vpn-relay-install-sidecars.sh",
    sidecarReloadScriptPath: "/usr/local/sbin/vpn-relay-reload-sidecars.sh",
    tier2CertScriptPath: "/usr/local/sbin/vpn-backbone-tier2-cert.sh",
  };
  }
  const layout = backboneLayout(renderCtx);
  const entrySd = renderCtx.entry.systemd;
  const exitSd = renderCtx.exit.systemd;
  return {
    ladderPath: layout.ladderPath,
    xrayConfigPath: layout.xrayConfigPath,
    xrayActiveRoutingPath: layout.xrayActiveRoutingPath,
    udpBridgePath: layout.udpBridgePath,
    udpExitPath: layout.udpExitPath,
    backboneUnit: layout.backboneUnit,
    backboneUdpBridgeUnit: layout.backboneUdpBridgeUnit,
    backboneUdpExitUnit: layout.backboneUdpExitUnit,
    backboneWatchdogUnit: layout.backboneWatchdogUnit,
    backboneWatchUnit: entrySd.backboneWatch,
    entryRelayUnit: entrySd.entryRelay,
    exitRelayUnit: exitSd.exitRelay,
    entryRelayFwUnit: entrySd.entryRelayFw,
    exitRuexitFwUnit: exitSd.exitRuexitFw,
    entrySubsHttpUnit: entrySd.entrySubsHttp,
    entrySubsSyncTimer: entrySd.entrySubsSyncTimer,
    entryFwScriptPath: pairFwScriptPath(renderCtx, "entry"),
    backboneWatchScriptPath: "/usr/local/sbin/vpn-backbone-watch.sh",
    exitRuexitFwScriptPath: exitRuexitFwScriptPath(renderCtx),
    sidecarInstallScriptPath: sidecarInstallScriptPath(renderCtx),
    sidecarReloadScriptPath: sidecarReloadScriptPath(renderCtx),
    tier2CertScriptPath: tier2CertScriptPath(renderCtx),
  };
}

function pairOwnedRelayEtcPath(path: string, renderCtx?: RelayRenderContext): boolean {
  if (!renderCtx) return path.startsWith(`${RELAY_ETC_DIR}/`);
  const prefixes = [
    renderCtx.entry.configDir,
    renderCtx.exit.configDir,
    renderCtx.entry.backboneConfigDir,
    renderCtx.exit.backboneConfigDir,
  ];
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`));
}

function shellRemoveSystemdEnablementSymlinks(unit: string): string {
  const q = shellQuote(unit);
  return `rm -f /etc/systemd/system/timers.target.wants/${unit} /etc/systemd/system/multi-user.target.wants/${unit}\n`;
}

function shellStopDisableUnit(unit: string): string {
  const q = shellQuote(unit);
  return `systemctl stop ${q} 2>/dev/null || true
systemctl disable ${q} 2>/dev/null || true
systemctl reset-failed ${q} 2>/dev/null || true
${shellRemoveSystemdEnablementSymlinks(unit)}`;
}

export function buildStopDisableUnitsShell(units: string[]): string {
  const unique = [...new Set(units)];
  if (unique.length === 0) return "";
  return unique.map(shellStopDisableUnit).join("");
}

export function buildOrphanUnitCleanupShell(
  units: string[],
  opts?: { geoRefreshEntryTimer?: boolean },
): string {
  const quoted = [...new Set(units)].map(shellQuote).join(" ");
  let script = "";
  if (quoted.length > 0) {
    script += `for u in ${quoted}; do
  load=$(systemctl show -p LoadState --value "$u" 2>/dev/null || echo "unknown")
  active=$(systemctl show -p ActiveState --value "$u" 2>/dev/null || echo "unknown")
  if [ "$load" = "not-found" ] && [ "$active" != "inactive" ] && [ "$active" != "dead" ] && [ "$active" != "unknown" ]; then
    systemctl stop "$u" 2>/dev/null || true
    systemctl reset-failed "$u" 2>/dev/null || true
  fi
done
`;
  }
  if (opts?.geoRefreshEntryTimer) {
    script += `geo_timer='vpn-geo-refresh-entry.timer'
geo_svc='vpn-geo-refresh-entry.service'
geo_want='/etc/systemd/system/timers.target.wants/vpn-geo-refresh-entry.timer'
geo_unit=${shellQuote(`${SYSTEMD_UNIT_DIR}/vpn-geo-refresh-entry.timer`)}
geo_bad=0
if [ -L "$geo_want" ] && [ ! -e "$geo_want" ]; then geo_bad=1; fi
if [ ! -f $geo_unit ]; then
  load=$(systemctl show -p LoadState --value "$geo_timer" 2>/dev/null || echo "unknown")
  if [ "$load" = "not-found" ]; then geo_bad=1; fi
  if [ -e "$geo_want" ] || systemctl is-active --quiet "$geo_timer" 2>/dev/null; then geo_bad=1; fi
fi
if [ "$geo_bad" = 1 ]; then
  systemctl stop "$geo_timer" "$geo_svc" 2>/dev/null || true
  systemctl disable "$geo_timer" 2>/dev/null || true
  systemctl reset-failed "$geo_timer" "$geo_svc" 2>/dev/null || true
  rm -f "$geo_want"
fi
`;
  }
  return script;
}

export function buildEntrySubsSyncPostExitShell(renderCtx: RelayRenderContext): string {
  const syncScript = subsSyncScriptPath(renderCtx);
  const timer = renderCtx.entry.systemd.entrySubsSyncTimer;
  const syncUnit = renderCtx.entry.systemd.entrySubsSync;
  return `systemctl enable ${shellQuote(timer)} 2>/dev/null || true
if [ -x ${shellQuote(syncScript)} ]; then
  ${shellQuote(syncScript)}
fi
systemctl start ${shellQuote(syncUnit)} 2>/dev/null || true
systemctl start ${shellQuote(timer)} 2>/dev/null || true
`;
}

/** Active stack paths written by exit {@code deploy_configs} (must be backed up / rolled back). */
export const EXIT_DEPLOY_ACTIVE_PATHS = [
  `${RELAY_ETC_DIR}/rathole-client.toml`,
  `${RELAY_ETC_DIR}/backbone.active`,
] as const;

/** Every remote path the renderer may write for a pair (apply backup + rollback coverage). */
export function renderedRelayRemotePaths(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
): { entry: string[]; exit: string[] } {
  const entry = Object.keys(renderEntryRelayFiles(config, secrets, undefined, undefined, ctx, pairIds).files).sort();
  const exit = Object.keys(renderExitRelayFiles(config, secrets, undefined, ctx, pairIds).files).sort();
  return { entry, exit };
}

function isolatedEntryUnits(ctx: RelayRenderContext): string[] {
  const s = ctx.entry.systemd;
  return [
    s.entryRelay,
    s.backbone,
    s.backboneUdpBridge,
    s.backboneWatchdog,
    s.entryRelayFw,
    s.entrySubsHttp,
    s.entrySubsSync,
    s.entrySubsSyncTimer,
  ];
}

function isolatedExitUnits(ctx: RelayRenderContext, config: RelayPairConfig): string[] {
  const s = ctx.exit.systemd;
  const units = [
    s.exitRelay,
    s.sidecarXrayExit,
    s.backboneUdpExit,
    s.backboneWatch,
    s.backboneWatchTimer,
    s.sidecarHy2,
    s.sidecarHy2b,
    s.sidecarTuic,
    s.sidecarVision,
    s.sidecarSelfsteal,
    ...(tieredIsolatedSkipsRuexit(config) ? [] : [s.exitRuexitFw]),
    s.backboneXrayExit,
  ];
  const cdn = activeCdnFallback(config);
  const cdnUnit = resolvePairCdnUnitForApply(config);
  if (cdn && cdnUnit && !cdn.skipXrayService) {
    units.push(cdnUnit);
    if (cdn.hcDelayEnabled) {
      units.push("cdn-hc-delay.service", "cdn-hc-delay-xray.service");
    }
  }
  return units;
}

function resolvePairCdnUnitForApply(config: RelayPairConfig): string | null {
  const rawName = config.cdnFallback?.serviceName?.trim();
  if (!rawName || !/^[a-z0-9][a-z0-9_-]*$/i.test(rawName)) return null;
  return `${rawName}.service`;
}

export function entryRelayUnitNamesForContext(ctx?: RelayRenderContext): string[] {
  if (ctx) return isolatedEntryUnits(ctx);
  return entryRelayUnitNames();
}

export function exitRelayUnitNamesForContext(
  ctx?: RelayRenderContext,
  config?: RelayPairConfig,
): string[] {
  if (ctx && config) return isolatedExitUnits(ctx, config);
  return exitRelayUnitNames();
}

export function relayBackupPathsForSide(
  side: "entry" | "exit",
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  ctx?: RelayRenderContext,
  pairIds?: Partial<RelayRenderPairIds>,
): string[] {
  const paths = renderedRelayRemotePaths(config, secrets, ctx, pairIds)[side];
  if (
    side === "exit" &&
    !(ctx && usesXrayTieredBackbone(config))
  ) {
    return [...new Set([...paths, ...EXIT_DEPLOY_ACTIVE_PATHS])].sort();
  }
  if (side === "exit" && ctx && usesXrayTieredBackbone(config)) {
    const layout = backboneLayout(ctx);
    const tier2Nginx = conversionReusesLegacyTier2Vhost(config) ? [] : [layout.tier2NginxConfPath];
    return [...new Set([...paths, ...tier2Nginx])].sort();
  }
  return paths;
}

export function buildBackupScript(
  stamp: string,
  paths: string[],
  unitNames: string[] = [],
  opts?: { compactUnitEnablement?: boolean },
): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const units = unitNames.map((u) => `'${u.replace(/'/g, "'\\''")}'`).join(" ");
  const unitEnableLines = opts?.compactUnitEnablement
    ? `    enabled=$(systemctl is-enabled "$u" 2>/dev/null || true)
    enabled=$(printf '%s\\n' "$enabled" | head -n 1)
    [ -n "$enabled" ] || enabled="not-found"
    echo "$u $enabled" >> "$state"`
    : `    enabled=$(systemctl is-enabled "$u" 2>/dev/null || echo "unknown")
    echo "$u $enabled" >> "$state"`;
  return `set -euo pipefail
stamp='${stamp.replace(/'/g, "'\\''")}'
base="/var/backups/vpn-manager-relay/$stamp"
mkdir -p "$base"
manifest="$base/MANIFEST"
: > "$manifest"
for f in ${quoted}; do
  if [ -e "$f" ]; then
    echo "present $f" >> "$manifest"
    dest="$base$f"
    mkdir -p "$(dirname "$dest")"
    cp -a "$f" "$dest"
  else
    echo "absent $f" >> "$manifest"
  fi
done
if [ -n "${units}" ]; then
  state="$base/unit-enablement.txt"
  : > "$state"
  for u in ${units}; do
${unitEnableLines}
  done
fi
`;
}

/** Units that must be restarted after rollback so no daemon keeps a removed config path open. */
export function rollbackStackRestartUnits(
  side: "entry" | "exit",
  opts?: {
    xrayTieredBackbone?: boolean;
    renderCtx?: RelayRenderContext;
    restartMgmtPortal?: boolean;
    config?: RelayPairConfig;
  },
): string[] {
  const xrayTiered = opts?.xrayTieredBackbone === true;
  const ac = relayApplyPathContext(opts?.renderCtx);
  const includeMgmtPortal =
    opts?.renderCtx != null ? opts.restartMgmtPortal === true : opts?.restartMgmtPortal !== false;
  if (side === "entry") {
    if (xrayTiered) {
      const units = [ac.backboneUnit, ac.backboneUdpBridgeUnit, ac.backboneWatchdogUnit];
      if (includeMgmtPortal) units.push(MGMT_PORTAL_SERVICE_NAME);
      return units;
    }
    return [ac.entryRelayUnit];
  }
  if (xrayTiered) {
    const xrayExitUnit = opts?.renderCtx
      ? opts.renderCtx.exit.systemd.backboneXrayExit
      : XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;
    const units = [xrayExitUnit, ac.backboneUdpExitUnit];
    if (opts?.config && tieredIsolatedSkipsRuexit(opts.config)) {
      return units;
    }
    return [...units, ac.exitRuexitFwUnit];
  }
  return [ac.exitRelayUnit, ac.backboneWatchUnit];
}

export function buildRollbackScript(
  stamp: string,
  paths: string[],
  restartUnits: string,
  opts?: { createdPaths?: string[]; unitNames?: string[]; nginxReload?: boolean | "manifest" },
): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const created = (opts?.createdPaths ?? []).map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const units = (opts?.unitNames ?? []).map((u) => `'${u.replace(/'/g, "'\\''")}'`).join(" ");
  const nginxBlockStatic = `if command -v nginx >/dev/null 2>&1; then
  if nginx -t >/dev/null 2>&1; then
    (command -v systemctl >/dev/null 2>&1 && systemctl reload nginx) || true
  fi
fi
`;
  const nginxBlockManifest = `reload_nginx=0
if grep -E '^(present|absent) /etc/nginx/.*\\.conf$' "$manifest" >/dev/null 2>&1; then
  reload_nginx=1
fi
if [ -f "$base/CREATED" ]; then
  while read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      /etc/nginx/*.conf) reload_nginx=1 ;;
    esac
  done < "$base/CREATED"
fi
if [ "$reload_nginx" -eq 1 ] && command -v nginx >/dev/null 2>&1; then
  if nginx -t >/dev/null 2>&1; then
    (command -v systemctl >/dev/null 2>&1 && systemctl reload nginx) || true
  fi
fi
`;
  const nginxBlock =
    opts?.nginxReload === "manifest"
      ? nginxBlockManifest
      : opts?.nginxReload
        ? nginxBlockStatic
        : "";
  const stopBeforeRemoveHelper = `stop_disable_created_unit() {
  f="$1"
  case "$f" in
    /etc/systemd/system/*)
      case "$f" in
        *.service|*.timer)
          u=$(basename "$f")
          systemctl stop "$u" 2>/dev/null || true
          systemctl disable "$u" 2>/dev/null || true
          systemctl reset-failed "$u" 2>/dev/null || true
          rm -f "/etc/systemd/system/timers.target.wants/$u" "/etc/systemd/system/multi-user.target.wants/$u"
          ;;
      esac
      ;;
  esac
}
`;
  const removeCreated =
    created.length > 0
      ? `for f in ${created}; do
  if grep -q "^present $f$" "$manifest" 2>/dev/null; then continue; fi
  stop_disable_created_unit "$f"
  rm -f "$f"
done
`
      : "";
  const removeCreatedFile = `if [ -f "$base/CREATED" ]; then
  while read -r f; do
    [ -n "$f" ] || continue
    if grep -q "^present $f$" "$manifest" 2>/dev/null; then continue; fi
    stop_disable_created_unit "$f"
    rm -f "$f"
  done < "$base/CREATED"
fi
`;
  const removeAbsentNowPresent = `while read -r status path; do
  [ "$status" = "absent" ] || continue
  [ -n "$path" ] || continue
  if [ -e "$path" ]; then
    stop_disable_created_unit "$path"
    rm -f "$path"
  fi
done < "$manifest"
`;
  const restoreUnits =
    units.length > 0
      ? `if [ -f "$base/unit-enablement.txt" ]; then
  while read -r u state; do
    [ -n "$u" ] || continue
    case "$state" in
      enabled|static)
        if systemctl list-unit-files "$u" 2>/dev/null | grep -qE '^[^[:space:]]'; then
          systemctl unmask "$u" 2>/dev/null || true
          systemctl enable "$u" 2>/dev/null || true
        fi
        ;;
      disabled)
        if systemctl list-unit-files "$u" 2>/dev/null | grep -qE '^[^[:space:]]'; then
          systemctl disable "$u" 2>/dev/null || true
        fi
        ;;
      masked)
        if systemctl list-unit-files "$u" 2>/dev/null | grep -qE '^[^[:space:]]'; then
          systemctl mask "$u" 2>/dev/null || true
        fi
        ;;
      not-found)
        systemctl disable "$u" 2>/dev/null || true
        systemctl reset-failed "$u" 2>/dev/null || true
        ;;
      unknown|*) ;;
    esac
  done < "$base/unit-enablement.txt"
fi
`
      : "";
  return `set -euo pipefail
base="/var/backups/vpn-manager-relay/${stamp.replace(/'/g, "'\\''")}"
manifest="$base/MANIFEST"
test -d "$base" || { echo "missing backup dir: $base" >&2; exit 1; }
test -f "$manifest" || { echo "missing backup manifest: $manifest" >&2; exit 1; }
${stopBeforeRemoveHelper}for f in ${quoted}; do
  src="$base$f"
  [ -f "$src" ] || continue
  mkdir -p "$(dirname "$f")"
  cp -a "$src" "$f"
done
while read -r status path; do
  [ "$status" = "present" ] || continue
  [ -n "$path" ] || continue
  case "$path" in
    *..*) continue ;;
    /etc/nginx/conf.d/*/*) continue ;;
    /etc/nginx/conf.d/vpn-manager-cdn*.conf) ;;
    *) continue ;;
  esac
  src="$base$path"
  [ -f "$src" ] || continue
  mkdir -p "$(dirname "$path")"
  cp -a "$src" "$path"
done < "$manifest"
rm -rf '/usr/local/lib/vpn-backbone/__pycache__'
${removeCreated}${removeCreatedFile}${removeAbsentNowPresent}${restoreUnits}systemctl daemon-reload
${nginxBlock}${restartUnits}
`;
}

function requireUnitActiveBlock(unitShellLiteral: string, unitEchoName: string): string {
  return `for _try in $(seq 1 15); do
  if systemctl is-active --quiet ${unitShellLiteral}; then break; fi
  sleep 1
  if [ "$_try" -eq 15 ]; then
    echo "unit ${unitEchoName} not active after restart" >&2
    journalctl -u ${unitShellLiteral} --no-pager -n 15 -o cat >&2 || true
    exit 1
  fi
done`;
}

export function buildRequireUnitsActiveShell(
  units: string[],
  opts?: { skipMissingUnits?: boolean },
): string {
  if (units.length === 0) return "";
  const quoted = units.map((u) => `'${u.replace(/'/g, "'\\''")}'`);
  if (opts?.skipMissingUnits) {
    return `for u in ${quoted.join(" ")}; do
  if ! systemctl list-unit-files "$u" 2>/dev/null | grep -qE '^[^[:space:]]+'; then continue; fi
  ${requireUnitActiveBlock('"$u"', "$u")}
done`;
  }
  return units
    .map((u) => {
      const q = `'${u.replace(/'/g, "'\\''")}'`;
      return requireUnitActiveBlock(q, q);
    })
    .join("\n");
}

/** Stop legacy sing-box `ss-fast-exit` before Xray `ru-hub` binds the same localhost port on tiered exits. */
/** Ensure ladder/stability modules exist and drop stale CPython bytecode before watchdog restart. */
export const BACKBONE_FAILOVER_GRACE_UNTIL_BASENAME = "failover-grace-until";

/** Bump entry-backbone watchdog grace so tier5-reverse probes can recover after coordinated restarts. */
export function renderBackboneFailoverGraceBumpShell(
  stateDir = "/var/lib/vpn-backbone",
  graceSec?: number,
): string {
  const dir = shellQuote(stateDir);
  const file = shellQuote(`${stateDir.replace(/\/$/, "")}/${BACKBONE_FAILOVER_GRACE_UNTIL_BASENAME}`);
  const bumpSec = graceSec ?? 20;
  return `mkdir -p ${dir}
grace_until=$(( $(date +%s) + \${WATCHDOG_TIER5_GRACE_S:-${bumpSec}} ))
printf '%s\\n' "$grace_until" > ${file}
`;
}

export function unitRestartShouldBumpBackboneFailoverGrace(unit: string): boolean {
  if (unit.includes("watchdog") || unit.includes("watch.service")) return false;
  return (
    unit.includes("backbone") ||
    unit.includes("xray-exit") ||
    unit.includes("xray_exit") ||
    (unit.includes("udp") && unit.includes("exit"))
  );
}

export function buildEntryBackboneWatchdogPreflightShell(renderCtx?: RelayRenderContext): string {
  const ac = relayApplyPathContext(renderCtx);
  return `rm -rf '/usr/local/lib/vpn-backbone/__pycache__'
${requireFileExistsShell(ac.ladderPath)}
${requireFileExistsShell(BACKBONE_STABILITY_MODULE_PATH)}
${requireFileExistsShell(WATCHDOG_SCRIPT_PATH)}
`;
}

export { buildStopAndDisableLegacyVpnFastShell, buildRemoveLegacyFastConfigShell } from "./legacyFastCleanup";
export { buildStopLegacyExitVpnFastBeforeXrayShell } from "./legacyFastCleanup";

export function buildRestartUnitsShell(
  units: string[],
  opts?: {
    daemonReload?: boolean;
    skipMissingUnits?: boolean;
    preRestartShell?: string;
    runtimeStampByUnit?: Record<string, { stampPath: string; fingerprint: string }>;
    backboneFailoverGraceStateDir?: string;
  },
): string {
  if (units.length === 0) return "";
  const reload = opts?.daemonReload === false ? "" : "systemctl daemon-reload\n";
  const pre = opts?.preRestartShell ? `${opts.preRestartShell}\n` : "";
  const unique = [...new Set(units)];
  const restartOne = (u: string) => {
    const q = `'${u.replace(/'/g, "'\\''")}'`;
    const restartCmd = opts?.skipMissingUnits
      ? `if systemctl list-unit-files '${u}' 2>/dev/null | grep -qE '^[^[:space:]]+'; then
  ${shellSystemctlWithJournal("restart", q)}
fi`
      : shellSystemctlWithJournal("restart", q);
    const waitActive = buildRequireUnitsActiveShell([u], opts);
    const stamp = opts?.runtimeStampByUnit?.[u];
    const stampWrite = stamp
      ? `mkdir -p '${stamp.stampPath.replace(/\/[^/]+$/, "").replace(/'/g, "'\\''")}'
printf '%s\\n' '${stamp.fingerprint.replace(/'/g, "'\\''")}' > '${stamp.stampPath.replace(/'/g, "'\\''")}'`
      : "";
    const graceBump =
      opts?.backboneFailoverGraceStateDir && unitRestartShouldBumpBackboneFailoverGrace(u)
        ? renderBackboneFailoverGraceBumpShell(opts.backboneFailoverGraceStateDir)
        : "";
    return `${restartCmd}
${waitActive}${stampWrite ? `\n${stampWrite}` : ""}${graceBump ? `\n${graceBump}` : ""}`;
  };
  const restart = unique.map(restartOne).join("\n");
  return `${reload}${pre}${restart}`;
}

function isInactiveStackRelayPath(path: string, backboneActive: "v4" | "v6"): boolean {
  if (path.endsWith("fast.v4.json") || path.endsWith("fast.v6.json")) return true;
  if (backboneActive === "v6") {
    return path.endsWith("rathole-client.v4.toml");
  }
  return path.endsWith("rathole-client.v6.toml");
}

/**
 * Returns active-stack paths on exit (`/etc/vpn-relay/rathole-client.toml`)
 * whose on-host content differs from the desired variant for `backboneActive`.
 */
export function exitActiveStackDriftPaths(
  exitDesired: Record<string, string>,
  exitActual: Record<string, string>,
  backboneActive: "v4" | "v6",
): string[] {
  const drifted: string[] = [];
  const pairs: [string, string][] = [
    [`${RELAY_ETC_DIR}/rathole-client.${backboneActive}.toml`, `${RELAY_ETC_DIR}/rathole-client.toml`],
  ];
  for (const [variantPath, activePath] of pairs) {
    const desiredVariant = exitDesired[variantPath];
    if (desiredVariant === undefined) continue;
    if (!relayApplyContentEqual(activePath, desiredVariant, exitActual[activePath])) {
      drifted.push(activePath);
    }
  }
  return drifted;
}

export function filterChangedFiles(
  desired: Record<string, string>,
  actual: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, content] of Object.entries(desired)) {
    if (!relayApplyContentEqual(path, content, actual[path])) out[path] = content;
  }
  return out;
}

function entryBackboneRuntimePath(path: string, renderCtx?: RelayRenderContext): boolean {
  const ac = relayApplyPathContext(renderCtx);
  if (renderCtx) {
    const layout = backboneLayout(renderCtx);
    return (
      path === layout.xrayConfigPath ||
      path === layout.xrayActiveRoutingPath ||
      path === layout.udpBridgePath
    );
  }
  return (
    path === ac.xrayConfigPath ||
    path === ac.xrayActiveRoutingPath ||
    path === ac.udpBridgePath ||
    path === XRAY_BACKBONE_CONFIG_PATH ||
    path === XRAY_BACKBONE_ACTIVE_ROUTING_PATH ||
    path === XRAY_BACKBONE_UDP_BRIDGE_PATH
  );
}

function exitBackboneRuntimePath(path: string, renderCtx?: RelayRenderContext): boolean {
  const ac = relayApplyPathContext(renderCtx);
  if (renderCtx) {
    const layout = backboneLayout(renderCtx);
    return path === layout.xrayExitConfigPath || path === layout.udpExitPath;
  }
  return (
    path === ac.xrayConfigPath ||
    path === ac.udpExitPath ||
    path === XRAY_BACKBONE_CONFIG_PATH ||
    path === XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH
  );
}

export function entryRelayUnitNames(): string[] {
  return [
    "vpn-relay.service",
    "vpn-backbone.service",
    "vpn-backbone-udp-bridge.service",
    "vpn-backbone-watchdog.service",
    "vpn-relay-fw.service",
    "vpn-subs-http.service",
    "vpn-subs-sync.service",
    "vpn-subs-sync.timer",
  ];
}

export function exitRelayUnitNames(): string[] {
  return [
    "vpn-relay.service",
    XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
    XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT,
    "vpn-backbone-watch.service",
    "test-hy2.service",
    "test-hy2-b.service",
    "test-tuic.service",
    "test-selfsteal-caddy.service",
    "vpn-ruexit-fw.service",
    "xray-cdn.service",
    "cdn-hc-delay.service",
    "cdn-hc-delay-xray.service",
  ];
}

export function entryRestartUnitsForChangedPaths(
  changed: Set<string>,
  renderCtx?: RelayRenderContext,
): string[] {
  const ac = relayApplyPathContext(renderCtx);
  const units = new Set<string>();
  const add = (u: string) => units.add(u);
  for (const p of changed) {
    const systemdUnit = systemdUnitFromUnitFilePath(p);
    if (systemdUnit) {
      if (!skipServiceWhenTimerAlsoChanged(p, changed)) add(systemdUnit);
      continue;
    }
    if (pairOwnedRelayEtcPath(p, renderCtx) || (!renderCtx && p.startsWith(`${RELAY_ETC_DIR}/`))) {
      if (renderCtx) {
        if (entryBackboneRuntimePath(p, renderCtx)) {
          add(ac.backboneUnit);
          add(ac.backboneUdpBridgeUnit);
        } else if (
          p === backboneLayout(renderCtx).ladderPath ||
          p === BACKBONE_LADDER_PATH
        ) {
          add(ac.backboneWatchdogUnit);
        }
      } else if (p === BACKBONE_LADDER_PATH || p === ac.ladderPath) {
        add(ac.backboneWatchdogUnit);
      } else if (entryBackboneRuntimePath(p, renderCtx)) {
        add(ac.backboneUnit);
        add(ac.backboneUdpBridgeUnit);
      } else if (
        !p.includes("backbone-ladder") &&
        (p.endsWith(".toml") || p.endsWith(".json"))
      ) {
        add(ac.entryRelayUnit);
      }
    }
    if (p === "/usr/local/sbin/vpn-backbone-watchdog.sh" || p === "/usr/local/lib/vpn-backbone/watchdog.py") {
      add(ac.backboneWatchdogUnit);
    }
    if (p === "/usr/local/sbin/vpn-relay-fw.sh" || p === ac.entryFwScriptPath) {
      add(ac.entryRelayFwUnit);
    }
    if (p.includes("vpn-subs") && !(p.includes("nginx") && p.endsWith(".conf"))) {
      add(ac.entrySubsHttpUnit);
      add(ac.entrySubsSyncTimer);
    }
  }
  return [...units];
}

export function exitRestartUnitsForChangedPaths(
  changed: Set<string>,
  opts?: {
    backboneActive?: "v4" | "v6";
    xrayTieredBackbone?: boolean;
    renderCtx?: RelayRenderContext;
    config?: import("./types").RelayPairConfig;
    secrets?: import("./types").RelayPairSecrets;
  },
): string[] {
  const backboneActive = opts?.backboneActive ?? "v6";
  const renderCtx = opts?.renderCtx;
  const ac = relayApplyPathContext(renderCtx);
  const xrayExitUnit = renderCtx ? renderCtx.exit.systemd.backboneXrayExit : XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;
  const sidecarPhaseExcluded = renderCtx ? exitSidecarUnitsExcludedFromPhaseRestart(renderCtx) : null;
  const vision = opts?.config && opts.secrets ? shouldRenderVisionSidecar(opts.config, opts.secrets) : false;
  const exitXray =
    opts?.config && opts.secrets ? shouldRenderExitXraySidecar(opts.config, opts.secrets) : false;
  const units = new Set<string>();
  for (const p of changed) {
    const systemdUnit = systemdUnitFromUnitFilePath(p);
    if (systemdUnit) {
      if (sidecarPhaseExcluded?.has(systemdUnit)) {
        continue;
      }
      if (!skipServiceWhenTimerAlsoChanged(p, changed)) units.add(systemdUnit);
      continue;
    }
    const cdnCfgMatch = p.match(/^\/etc\/vpn-relay\/(xray-cdn[a-zA-Z0-9_-]*)\.json$/);
    if (cdnCfgMatch) {
      units.add(`${cdnCfgMatch[1]}.service`);
      continue;
    }
    if (
      renderCtx &&
      isExitSidecarMainConfigPath(p, renderCtx, { includeVision: vision, includeExitXray: exitXray })
    ) {
      continue;
    }
    for (const u of unitsForChangedExitPath(p, changed, renderCtx, opts?.config, opts?.secrets)) {
      if (sidecarPhaseExcluded?.has(u)) continue;
      units.add(u);
    }
    const relayEtc =
      pairOwnedRelayEtcPath(p, renderCtx) &&
      (p.endsWith(".toml") || p.endsWith(".json") || p.endsWith(".nft")) &&
      !isInactiveStackRelayPath(p, backboneActive);
    const legacyRelayEtc =
      !renderCtx &&
      p.startsWith(`${RELAY_ETC_DIR}/`) &&
      (p.endsWith(".toml") || p.endsWith(".json") || p.endsWith(".nft")) &&
      !isInactiveStackRelayPath(p, backboneActive);
    if (relayEtc || legacyRelayEtc || EXIT_DEPLOY_ACTIVE_PATHS.some((ap) => ap === p)) {
      if (opts?.xrayTieredBackbone && renderCtx) {
        if (exitBackboneRuntimePath(p, renderCtx)) {
          units.add(xrayExitUnit);
          if (p === backboneLayout(renderCtx).udpExitPath) {
            units.add(ac.backboneUdpExitUnit);
          }
        } else if (
          p === backboneLayout(renderCtx).exitLadderPath ||
          p === BACKBONE_LADDER_PATH
        ) {
          units.add(ac.backboneWatchUnit);
        }
      } else if (exitBackboneRuntimePath(p, renderCtx) || p === ac.xrayConfigPath) {
        units.add(xrayExitUnit);
        if (p === ac.udpExitPath) {
          units.add(ac.backboneUdpExitUnit);
        }
      } else {
        units.add(ac.exitRelayUnit);
      }
    }
    if (p === ac.backboneWatchScriptPath) units.add(ac.backboneWatchUnit);
    const skipRuexit = opts?.config && tieredIsolatedSkipsRuexit(opts.config);
    if (
      !skipRuexit &&
      (p === ac.exitRuexitFwScriptPath ||
        p === "/usr/local/sbin/vpn-ruexit-fw.sh" ||
        p.endsWith("/ruexit-awg.nft") ||
        (renderCtx && p === exitRuexitNftPath(renderCtx)))
    ) {
      units.add(ac.exitRuexitFwUnit);
    }
  }
  return [...units];
}

export function relayNginxConfPathsChanged(changed: Set<string>): boolean {
  return [...changed].some((p) => p.includes("nginx") && p.endsWith(".conf"));
}

export function entryNginxPathsChanged(changed: Set<string>): boolean {
  return relayNginxConfPathsChanged(changed);
}

export function exitNginxPathsChanged(changed: Set<string>): boolean {
  return relayNginxConfPathsChanged(changed);
}

export function systemdEnableNowShell(
  changed: Set<string>,
  opts?: { excludeUnits?: string[]; desiredPaths?: Set<string> },
): string {
  const exclude = new Set(opts?.excludeUnits ?? []);
  const desiredPaths = opts?.desiredPaths ?? changed;
  const units = new Set<string>();
  for (const p of changed) {
    const m = p.match(/^\/etc\/systemd\/system\/(.+)\.(service|timer)$/);
    if (m) {
      const timerPath = `/etc/systemd/system/${m[1]}.timer`;
      if (m[2] === "service" && desiredPaths.has(timerPath)) continue;
      const unit = `${m[1]}.${m[2]}`;
      if (!exclude.has(unit)) units.add(unit);
    }
  }
  if (units.size === 0) return "";
  return [...units]
    .map((u) => {
      const q = `'${u.replace(/'/g, "'\\''")}'`;
      return shellSystemctlWithJournal("enable --now", q);
    })
    .join("\n");
}