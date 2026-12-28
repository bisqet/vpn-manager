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
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import type { RelayRenderContext, RelayRenderPairIds } from "./relayRenderContext";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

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

function isolatedExitUnits(ctx: RelayRenderContext): string[] {
  const s = ctx.exit.systemd;
  return [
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
    s.exitRuexitFw,
    "xray-cdn.service",
    "cdn-hc-delay.service",
    "cdn-hc-delay-xray.service",
  ];
}

export function entryRelayUnitNamesForContext(ctx?: RelayRenderContext): string[] {
  if (ctx) return isolatedEntryUnits(ctx);
  return entryRelayUnitNames();
}

export function exitRelayUnitNamesForContext(ctx?: RelayRenderContext): string[] {
  if (ctx) return isolatedExitUnits(ctx);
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
  if (side === "exit") {
    return [...new Set([...paths, ...EXIT_DEPLOY_ACTIVE_PATHS])].sort();
  }
  return paths;
}

export function buildBackupScript(stamp: string, paths: string[], unitNames: string[] = []): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const units = unitNames.map((u) => `'${u.replace(/'/g, "'\\''")}'`).join(" ");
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
    enabled=$(systemctl is-enabled "$u" 2>/dev/null || echo "unknown")
    echo "$u $enabled" >> "$state"
  done
fi
`;
}

/** Units that must be restarted after rollback so no daemon keeps a removed config path open. */
export function rollbackStackRestartUnits(
  side: "entry" | "exit",
  opts?: { xrayTieredBackbone?: boolean },
): string[] {
  const xrayTiered = opts?.xrayTieredBackbone === true;
  if (side === "entry") {
    return xrayTiered
      ? [
          "vpn-backbone.service",
          "vpn-backbone-udp-bridge.service",
          "vpn-backbone-watchdog.service",
          MGMT_PORTAL_SERVICE_NAME,
        ]
      : ["vpn-relay.service"];
  }
  return xrayTiered
    ? [XRAY_BACKBONE_EXIT_SYSTEMD_UNIT, XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT, "vpn-ruexit-fw.service"]
    : ["vpn-relay.service", "vpn-backbone-watch.service"];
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
  const removeCreated =
    created.length > 0
      ? `for f in ${created}; do
  if grep -q "^present $f$" "$manifest" 2>/dev/null; then continue; fi
  rm -f "$f"
done
`
      : "";
  const removeCreatedFile = `if [ -f "$base/CREATED" ]; then
  while read -r f; do
    [ -n "$f" ] || continue
    if grep -q "^present $f$" "$manifest" 2>/dev/null; then continue; fi
    rm -f "$f"
  done < "$base/CREATED"
fi
`;
  const removeAbsentNowPresent = `while read -r status path; do
  [ "$status" = "absent" ] || continue
  [ -n "$path" ] || continue
  if [ -e "$path" ]; then rm -f "$path"; fi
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
test -d "$base"
test -f "$manifest"
for f in ${quoted}; do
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
  if [ "$_try" -eq 15 ]; then echo "unit ${unitEchoName} not active after restart" >&2; exit 1; fi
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
export function buildEntryBackboneWatchdogPreflightShell(): string {
  return `rm -rf '/usr/local/lib/vpn-backbone/__pycache__'
test -f '${BACKBONE_LADDER_PATH.replace(/'/g, "'\\''")}'
test -f '${BACKBONE_STABILITY_MODULE_PATH.replace(/'/g, "'\\''")}'
test -f '${WATCHDOG_SCRIPT_PATH.replace(/'/g, "'\\''")}'
`;
}

export { buildStopAndDisableLegacyVpnFastShell, buildRemoveLegacyFastConfigShell } from "./legacyFastCleanup";
export { buildStopLegacyExitVpnFastBeforeXrayShell } from "./legacyFastCleanup";

export function buildRestartUnitsShell(
  units: string[],
  opts?: { daemonReload?: boolean; skipMissingUnits?: boolean; preRestartShell?: string },
): string {
  if (units.length === 0) return "";
  const reload = opts?.daemonReload === false ? "" : "systemctl daemon-reload\n";
  const pre = opts?.preRestartShell ? `${opts.preRestartShell}\n` : "";
  const restart = units
    .map((u) => {
      if (opts?.skipMissingUnits) {
        return `if systemctl list-unit-files '${u}' 2>/dev/null | grep -qE '^[^[:space:]]+'; then systemctl restart '${u}'; fi`;
      }
      return `systemctl restart '${u}'`;
    })
    .join("\n");
  return `${reload}${pre}${restart}
${buildRequireUnitsActiveShell(units, opts)}`;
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

function changedUsesXrayBackbone(changed: Set<string>): boolean {
  return (
    changed.has(XRAY_BACKBONE_CONFIG_PATH) ||
    changed.has(XRAY_BACKBONE_ACTIVE_ROUTING_PATH) ||
    changed.has(XRAY_BACKBONE_UDP_BRIDGE_PATH) ||
    changed.has(XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH) ||
    changed.has(`${RELAY_ETC_DIR}/backbone-ladder.json`)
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

export function entryRestartUnitsForChangedPaths(changed: Set<string>): string[] {
  const units = new Set<string>();
  const add = (u: string) => units.add(u);
  for (const p of changed) {
    if (p.startsWith("/etc/vpn-relay/")) {
      if (changedUsesXrayBackbone(changed) || p === XRAY_BACKBONE_CONFIG_PATH) {
        add("vpn-backbone.service");
        add("vpn-backbone-udp-bridge.service");
        if (changed.has(XRAY_BACKBONE_ACTIVE_ROUTING_PATH)) {
          add("vpn-backbone.service");
        }
        if (changed.has(BACKBONE_LADDER_PATH)) {
          add("vpn-backbone-watchdog.service");
        }
      } else {
        add("vpn-relay.service");
      }
    }
    if (p === "/usr/local/sbin/vpn-backbone-watchdog.sh" || p === "/usr/local/lib/vpn-backbone/watchdog.py") {
      add("vpn-backbone-watchdog.service");
    }
    if (p === "/usr/local/sbin/vpn-relay-fw.sh") add("vpn-relay-fw.service");
    if (p.includes("vpn-subs") && !(p.includes("nginx") && p.endsWith(".conf"))) {
      add("vpn-subs-http.service");
      add("vpn-subs-sync.timer");
    }
    const um = p.match(/^\/etc\/systemd\/system\/(.+)\.(service|timer)$/);
    if (um) {
      if (um[2] === "service" && changed.has(`/etc/systemd/system/${um[1]}.timer`)) continue;
      add(`${um[1]}.${um[2]}`);
    }
  }
  return [...units];
}

export function exitRestartUnitsForChangedPaths(
  changed: Set<string>,
  opts?: { backboneActive?: "v4" | "v6"; xrayTieredBackbone?: boolean },
): string[] {
  const backboneActive = opts?.backboneActive ?? "v6";
  const units = new Set<string>();
  for (const p of changed) {
    const cdnCfgMatch = p.match(/^\/etc\/vpn-relay\/(xray-cdn[a-zA-Z0-9_-]*)\.json$/);
    if (cdnCfgMatch) {
      units.add(`${cdnCfgMatch[1]}.service`);
      continue;
    }
    const relayEtc =
      p.startsWith("/etc/vpn-relay/") &&
      (p.endsWith(".toml") || p.endsWith(".json") || p.endsWith(".nft")) &&
      !isInactiveStackRelayPath(p, backboneActive);
    if (relayEtc || EXIT_DEPLOY_ACTIVE_PATHS.some((ap) => ap === p)) {
      if (changedUsesXrayBackbone(changed) || p === XRAY_BACKBONE_CONFIG_PATH) {
        units.add(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
        if (changed.has(XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH)) {
          units.add(XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT);
        }
      } else {
        units.add("vpn-relay.service");
      }
    }
    if (p === "/usr/local/sbin/vpn-backbone-watch.sh") units.add("vpn-backbone-watch.service");
    if (p === "/usr/local/sbin/vpn-ruexit-fw.sh" || p === "/etc/vpn-relay/ruexit-awg.nft") {
      units.add("vpn-ruexit-fw.service");
    }
    if (p.startsWith("/opt/vpn-manager/test-hy2-b")) units.add("test-hy2-b.service");
    else if (p.startsWith("/opt/vpn-manager/test-hy2")) units.add("test-hy2.service");
    if (p.startsWith("/opt/vpn-manager/test-tuic")) units.add("test-tuic.service");
    if (p.startsWith("/opt/vpn-manager/test-vless-vision")) units.add("test-vless-vision.service");
    if (p.startsWith("/opt/vpn-manager/test-xray-exit")) units.add("test-xray-exit.service");
    if (p.startsWith("/opt/vpn-manager/test-selfsteal")) units.add("test-selfsteal-caddy.service");
    const um = p.match(/^\/etc\/systemd\/system\/(.+)\.(service|timer)$/);
    if (um) {
      if (um[2] === "service" && changed.has(`/etc/systemd/system/${um[1]}.timer`)) continue;
      units.add(`${um[1]}.${um[2]}`);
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

export function systemdEnableNowShell(changed: Set<string>): string {
  const units = new Set<string>();
  for (const p of changed) {
    const m = p.match(/^\/etc\/systemd\/system\/(.+)\.(service|timer)$/);
    if (m) {
      if (m[2] === "service" && changed.has(`/etc/systemd/system/${m[1]}.timer`)) continue;
      units.add(`${m[1]}.${m[2]}`);
    }
  }
  if (units.size === 0) return "";
  return [...units].map((u) => `systemctl enable --now ${u} 2>/dev/null || true`).join("\n");
}