import { createHash } from "node:crypto";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { sha256Hex } from "../vpn/sshSftp";
import type { RelayRenderContext } from "./relayRenderContext";
import { backboneStateDir, sidecarInstallScriptPath } from "./relayRenderContext";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import {
  exitSidecarConfigPath,
  exitSidecarDir,
  type ExitSidecarSlot,
} from "./relaySidecarAuth";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import { shouldRenderExitXraySidecar, shouldRenderVisionSidecar } from "./relaySidecarAuth";
import { readRemoteSha256HexByPath } from "./relayRoutingExitApply";
import { backboneLayout } from "./relayBackboneLayout";
import { RELAY_ETC_DIR } from "./defaults";
import { tieredIsolatedSkipsRuexit } from "./isolatedRelay";
import { relayXrayBinFor } from "./relayXrayBinary";
import { WATCHDOG_SCRIPT_PATH } from "./xrayTieredBackbone/constants";

const SYSTEMD_DIR = "/etc/systemd/system";
const LEGACY_BACKBONE_WATCHDOG_SHELL = "/usr/local/sbin/vpn-backbone-watchdog.sh";

export function runtimePathsPresentOnHost(
  paths: readonly string[],
  digestByPath: Record<string, string | null>,
): string[] {
  return paths.filter((p) => digestByPath[p] != null);
}

/** Bootstrap adoption requires the managed unit file to exist on the host. */
export function canBootstrapUnitRuntimeStamp(
  paths: readonly string[],
  digestByPath: Record<string, string | null>,
): boolean {
  const unitFile = paths.find(
    (p) => p.startsWith(`${SYSTEMD_DIR}/`) && (p.endsWith(".service") || p.endsWith(".timer")),
  );
  return unitFile != null && digestByPath[unitFile] != null;
}

/** de-144 / Pair-1 CDN: never restart via relay apply phase orchestration. */
export const RELAY_PROTECTED_SYSTEMD_UNITS = new Set([
  "xray-cdn.service",
  "xray-cdn-retzor.service",
  "nginx.service",
  "cdn-quota-guard.service",
]);

export type UnitRuntimeStampAction = "unchanged" | "adopt" | "restart";

export type UnitRuntimeStampDecision = {
  unit: string;
  action: UnitRuntimeStampAction;
  fingerprint: string;
  stampPath: string;
  reason?: string;
};

const LEGACY_EXIT_SIDECAR_UNITS: Record<ExitSidecarSlot, string> = {
  hy2: "test-hy2.service",
  hy2b: "test-hy2-b.service",
  tuic: "test-tuic.service",
  vision: "test-vless-vision.service",
  selfsteal: "test-selfsteal-caddy.service",
  xrayExit: "test-xray-exit.service",
};

const LEGACY_SIDEcar_INSTALL_SCRIPT = "/usr/local/sbin/vpn-relay-install-sidecars.sh";

export function unitRuntimeStampPath(renderCtx: RelayRenderContext | undefined, unit: string): string {
  const base = renderCtx ? `${backboneStateDir(renderCtx)}/unit-runtime` : "/var/lib/vpn-manager-relay/unit-runtime";
  const safe = unit.replace(/[^a-zA-Z0-9@._+-]/g, "_");
  return `${base}/${safe}.applied-sha256`;
}

export function computeUnitRuntimeFingerprint(
  paths: readonly string[],
  material: Record<string, string>,
): string {
  return computeUnitRuntimeFingerprintFromDigests(paths, (p) =>
    material[p] !== undefined ? sha256Hex(material[p]) : null,
  );
}

export function computeUnitRuntimeFingerprintFromDigests(
  paths: readonly string[],
  digestForPath: (path: string) => string | null,
): string {
  const unique = [...new Set(paths)].sort();
  const h = createHash("sha256");
  for (const p of unique) {
    const digest = digestForPath(p) ?? "__MISSING__";
    h.update(p);
    h.update("\0");
    h.update(digest);
    h.update("\0");
  }
  return h.digest("hex");
}

export function systemdUnitFromUnitFilePath(path: string): string | null {
  const service = path.match(/^\/etc\/systemd\/system\/(.+)\.service$/);
  if (service) return `${service[1]}.service`;
  const timer = path.match(/^\/etc\/systemd\/system\/(.+)\.timer$/);
  if (timer) return `${timer[1]}.timer`;
  const dropSvc = path.match(/^\/etc\/systemd\/system\/(.+)\.service\.d\/.+\.conf$/);
  if (dropSvc) return `${dropSvc[1]}.service`;
  const dropTmr = path.match(/^\/etc\/systemd\/system\/(.+)\.timer\.d\/.+\.conf$/);
  if (dropTmr) return `${dropTmr[1]}.timer`;
  return null;
}

export function skipServiceWhenTimerAlsoChanged(path: string, changed: Set<string>): boolean {
  const m = path.match(/^\/etc\/systemd\/system\/(.+)\.service$/);
  if (!m) return false;
  return changed.has(`${SYSTEMD_DIR}/${m[1]}.timer`);
}

export function isExitSidecarMainConfigPath(
  path: string,
  renderCtx: RelayRenderContext | undefined,
  opts?: { includeVision?: boolean; includeExitXray?: boolean },
): boolean {
  const mains = [
    exitSidecarConfigPath(renderCtx, "hy2", "yaml"),
    exitSidecarConfigPath(renderCtx, "hy2b", "yaml"),
    exitSidecarConfigPath(renderCtx, "tuic", "json"),
  ];
  if (opts?.includeVision) mains.push(exitSidecarConfigPath(renderCtx, "vision", "json"));
  if (opts?.includeExitXray) mains.push(exitSidecarConfigPath(renderCtx, "xrayExit", "json"));
  return mains.includes(path);
}

export type ManagedExitSidecarSlot = "hy2" | "hy2b" | "tuic" | "vision" | "xrayExit";

export function exitSidecarSystemdUnit(
  renderCtx: RelayRenderContext | undefined,
  slot: ManagedExitSidecarSlot | "selfsteal",
): string {
  if (!renderCtx) return legacyExitSidecarUnitForSlot(slot);
  const sd = renderCtx.exit.systemd;
  switch (slot) {
    case "hy2":
      return sd.sidecarHy2;
    case "hy2b":
      return sd.sidecarHy2b;
    case "tuic":
      return sd.sidecarTuic;
    case "vision":
      return sd.sidecarVision;
    case "xrayExit":
      return sd.sidecarXrayExit;
    case "selfsteal":
      return sd.sidecarSelfsteal;
    default: {
      const _exhaustive: never = slot;
      return _exhaustive;
    }
  }
}

export function legacyExitSidecarUnitForSlot(slot: ExitSidecarSlot): string {
  return LEGACY_EXIT_SIDECAR_UNITS[slot];
}

function legacyExitSidecarSlotForPath(path: string): ExitSidecarSlot | null {
  const slots: ExitSidecarSlot[] = ["hy2", "hy2b", "tuic", "vision", "selfsteal", "xrayExit"];
  for (const slot of slots) {
    const dir = exitSidecarDir(undefined, slot);
    if (path === dir || path.startsWith(`${dir}/`)) return slot;
  }
  return null;
}

export function managedExitSidecarSlots(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): ManagedExitSidecarSlot[] {
  const slots: ManagedExitSidecarSlot[] = ["hy2", "hy2b", "tuic"];
  if (shouldRenderVisionSidecar(config, secrets)) slots.push("vision");
  if (shouldRenderExitXraySidecar(config, secrets)) slots.push("xrayExit");
  return slots;
}

/** True when a changed exit path touches a managed sidecar unit or its runtime inputs. */
export function exitChangedTouchesManagedSidecar(
  changedPaths: Set<string>,
  renderCtx: RelayRenderContext | undefined,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): boolean {
  const sidecarUnits = new Set<string>();
  for (const slot of managedExitSidecarSlots(config, secrets)) {
    sidecarUnits.add(exitSidecarSystemdUnit(renderCtx, slot));
  }
  sidecarUnits.add(exitSidecarSystemdUnit(renderCtx, "selfsteal"));
  const installScript = sidecarInstallScriptPathForContext(renderCtx);
  for (const p of changedPaths) {
    if (p.includes("/unit-runtime/") || p.endsWith(".applied-sha256")) continue;
    if (p === installScript) return true;
    const unit = systemdUnitFromUnitFilePath(p);
    if (unit && sidecarUnits.has(unit)) return true;
    for (const slot of [...managedExitSidecarSlots(config, secrets), "selfsteal"] as const) {
      const dir = exitSidecarDir(renderCtx, slot === "selfsteal" ? "selfsteal" : slot);
      if (p === dir || p.startsWith(`${dir}/`)) return true;
    }
  }
  return false;
}

function exitSidecarSlotForPath(path: string, renderCtx: RelayRenderContext): ExitSidecarSlot | null {
  const slots: ExitSidecarSlot[] = ["hy2", "hy2b", "tuic", "vision", "selfsteal", "xrayExit"];
  for (const slot of slots) {
    const dir = exitSidecarDir(renderCtx, slot);
    if (path === dir || path.startsWith(`${dir}/`)) return slot;
  }
  return null;
}

export function sidecarInstallScriptConsumerUnits(renderCtx: RelayRenderContext | undefined): string[] {
  if (renderCtx) {
    const sd = renderCtx.exit.systemd;
    return [sd.sidecarHy2, sd.sidecarHy2b, sd.sidecarSelfsteal];
  }
  return [
    LEGACY_EXIT_SIDECAR_UNITS.hy2,
    LEGACY_EXIT_SIDECAR_UNITS.hy2b,
    LEGACY_EXIT_SIDECAR_UNITS.selfsteal,
  ];
}

export function sidecarInstallScriptPathForContext(renderCtx: RelayRenderContext | undefined): string {
  return renderCtx ? sidecarInstallScriptPath(renderCtx) : LEGACY_SIDEcar_INSTALL_SCRIPT;
}

function systemdDropInPathsFromKeys(unit: string, keys: Iterable<string>): string[] {
  const prefix = `${SYSTEMD_DIR}/${unit}.d/`;
  return [...keys].filter((p) => p.startsWith(prefix) && p.endsWith(".conf"));
}

function binaryPathsForSidecarSlot(
  slot: ManagedExitSidecarSlot | "selfsteal",
  config?: RelayPairConfig,
): string[] {
  switch (slot) {
    case "hy2":
    case "hy2b":
      return ["/usr/local/bin/hysteria"];
    case "tuic":
    case "vision":
      return ["/usr/local/bin/sing-box"];
    case "selfsteal":
      return ["/usr/local/bin/caddy"];
    case "xrayExit":
      return [config ? relayXrayBinFor(config) : "/usr/local/bin/xray"];
    default: {
      const _exhaustive: never = slot;
      return _exhaustive;
    }
  }
}

export function exitSidecarUnitsExcludedFromPhaseRestart(renderCtx: RelayRenderContext): Set<string> {
  const sd = renderCtx.exit.systemd;
  return new Set([
    sd.sidecarHy2,
    sd.sidecarHy2b,
    sd.sidecarTuic,
    sd.sidecarVision,
    sd.sidecarXrayExit,
    sd.sidecarSelfsteal,
  ]);
}

export function runtimeInputPathsForExitSidecarUnit(
  slot: ManagedExitSidecarSlot | "selfsteal",
  renderCtx: RelayRenderContext | undefined,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  pathKeys: Iterable<string>,
): string[] {
  if (!renderCtx) {
    if (slot === "selfsteal") {
      return runtimeInputPathsForLegacyExitSidecarUnit("selfsteal", pathKeys);
    }
    return runtimeInputPathsForLegacyExitSidecarUnit(slot, pathKeys);
  }
  const unit = exitSidecarSystemdUnit(renderCtx, slot);
  const keys = [...pathKeys];
  const paths: string[] = [`${SYSTEMD_DIR}/${unit}`, ...systemdDropInPathsFromKeys(unit, keys)];
  if (slot === "selfsteal") {
    paths.push(`${exitSidecarDir(renderCtx, "selfsteal")}/Caddyfile`);
  } else {
    const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
    paths.push(exitSidecarConfigPath(renderCtx, slot, ext));
  }
  paths.push(...binaryPathsForSidecarSlot(slot, config));
  if (slot === "hy2" || slot === "hy2b" || slot === "selfsteal") {
    paths.push(sidecarInstallScriptPathForContext(renderCtx));
  }
  if (slot === "tuic" || slot === "vision") {
    try {
      const { certPath, keyPath } = requireTuicTlsPaths(secrets, config, renderCtx);
      if (certPath) paths.push(certPath);
      if (keyPath) paths.push(keyPath);
    } catch {
      /* render may omit tls on some adoption paths */
    }
  }
  const sidecarDir = exitSidecarDir(renderCtx, slot === "selfsteal" ? "selfsteal" : slot);
  for (const p of keys) {
    if (p.startsWith(`${sidecarDir}/`)) paths.push(p);
  }
  return [...new Set(paths)];
}

export function runtimeInputPathsForLegacyExitSidecarUnit(
  slot: ExitSidecarSlot,
  pathKeys: Iterable<string>,
): string[] {
  const unit = legacyExitSidecarUnitForSlot(slot);
  const keys = [...pathKeys];
  const paths: string[] = [`${SYSTEMD_DIR}/${unit}`, ...systemdDropInPathsFromKeys(unit, keys)];
  if (slot === "selfsteal") {
    paths.push(`${exitSidecarDir(undefined, "selfsteal")}/Caddyfile`);
  } else {
    const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
    paths.push(exitSidecarConfigPath(undefined, slot, ext));
  }
  if (slot === "hy2" || slot === "hy2b") paths.push("/usr/local/bin/hysteria");
  if (slot === "tuic" || slot === "vision") paths.push("/usr/local/bin/sing-box");
  if (slot === "selfsteal") paths.push("/usr/local/bin/caddy");
  if (slot === "xrayExit") paths.push("/usr/local/bin/xray");
  if (slot === "hy2" || slot === "hy2b" || slot === "selfsteal") {
    paths.push(LEGACY_SIDEcar_INSTALL_SCRIPT);
  }
  const dir = exitSidecarDir(undefined, slot);
  for (const p of keys) {
    if (p.startsWith(`${dir}/`)) paths.push(p);
  }
  return [...new Set(paths)];
}

export function runtimeInputPathsForRelayBackboneUnit(
  side: "entry" | "exit",
  unit: string,
  renderCtx: RelayRenderContext | undefined,
  pathKeys: Iterable<string>,
  config?: RelayPairConfig,
): string[] {
  const keys = [...pathKeys];
  const xrayBin = config ? relayXrayBinFor(config) : "/usr/local/bin/xray";
  const paths: string[] = [`${SYSTEMD_DIR}/${unit}`, ...systemdDropInPathsFromKeys(unit, keys)];
  if (!renderCtx) {
    paths.push(xrayBin);
    return [...new Set(paths)];
  }
  const layout = backboneLayout(renderCtx);
  if (side === "entry") {
    const sd = renderCtx.entry.systemd;
    if (unit === layout.backboneUnit || unit === sd.backbone) {
      paths.push(layout.xrayConfigPath, layout.xrayActiveRoutingPath, xrayBin);
    }
    if (unit === layout.backboneUdpBridgeUnit || unit === sd.backboneUdpBridge) {
      paths.push(layout.udpBridgePath, xrayBin);
    }
    if (unit === layout.backboneWatchdogUnit || unit === sd.backboneWatchdog) {
      paths.push(layout.ladderPath, WATCHDOG_SCRIPT_PATH);
      if (unit === "vpn-backbone-watchdog.service") {
        paths.push(LEGACY_BACKBONE_WATCHDOG_SHELL);
      }
    }
  } else {
    const sd = renderCtx.exit.systemd;
    const udpTlsCert = `${layout.exitEtc}/udp-tls.crt`;
    const udpTlsKey = `${layout.exitEtc}/udp-tls.key`;
    if (unit === layout.xrayExitUnit || unit === sd.backboneXrayExit) {
      paths.push(layout.xrayExitConfigPath, layout.udpExitPath, xrayBin, udpTlsCert, udpTlsKey);
    }
    if (unit === layout.backboneUdpExitUnit) {
      paths.push(layout.udpExitPath, xrayBin, udpTlsCert, udpTlsKey);
    }
    if (unit === sd.backboneWatch) {
      paths.push("/usr/local/sbin/vpn-backbone-watch.sh");
    }
  }
  return [...new Set(paths)];
}

/** Align unitRuntime with reload script markers: drop skipped plans and record executed restarts. */
export function reconcileUnitRuntimeAfterSidecarReload(
  decisions: UnitRuntimeStampDecision[],
  reloadedUnits: readonly string[],
): UnitRuntimeStampDecision[] {
  const reloaded = new Set(reloadedUnits);
  const next = decisions.map((d) => {
    if (d.action !== "restart" || !d.reason?.startsWith("sidecar")) {
      return d;
    }
    if (reloaded.has(d.unit)) {
      return d;
    }
    return { ...d, action: "unchanged" as const, reason: "sidecar-reload-not-executed" };
  });
  const reportedRestart = new Set(next.filter((d) => d.action === "restart").map((d) => d.unit));
  for (const unit of reloadedUnits) {
    if (reportedRestart.has(unit)) continue;
    const prior = next.find((d) => d.unit === unit);
    next.push({
      unit,
      action: "restart",
      fingerprint: prior?.fingerprint ?? "",
      stampPath: prior?.stampPath ?? "",
      reason: "sidecar-reload-executed",
    });
    reportedRestart.add(unit);
  }
  return next;
}

export function classifyUnitRuntimeStampAction(opts: {
  remote: string | null;
  fingerprint: string;
  touched: boolean;
  force?: boolean;
  bootstrap?: "adopt" | "restart" | null;
}): UnitRuntimeStampAction {
  if (!opts.touched && !opts.force && opts.remote === opts.fingerprint) return "unchanged";
  if (opts.touched || opts.force) return "restart";
  if (opts.remote != null && opts.remote !== opts.fingerprint) return "restart";
  if (opts.bootstrap === "adopt") return "adopt";
  return "restart";
}

function shellQuotePath(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

export function renderUnitRuntimeStampBootstrapProbeScript(
  units: readonly { unit: string; paths: readonly string[] }[],
): string {
  const blocks = units.map(({ unit, paths }) => {
    const unitQ = shellQuotePath(unit);
    const pathQs = paths.map(shellQuotePath).join(" ");
    return `unit=${unitQ}
active=$(systemctl show -p ActiveState --value "$unit" 2>/dev/null || echo inactive)
if [ "$active" != "active" ]; then
  printf '%s\\trestart\\tinactive\\n' "$unit"
else
  start_raw=$(systemctl show -p ActiveEnterTimestamp --value "$unit" 2>/dev/null | tr -d '\\n' || true)
  case "$start_raw" in
    ""|n/a|0)
      printf '%s\\trestart\\tactive-no-start-ts\\n' "$unit"
      ;;
    *)
  start_epoch=$(date -d "$start_raw" +%s 2>/dev/null || echo 0)
  if [ -z "$start_epoch" ] || [ "$start_epoch" = "0" ]; then
    printf '%s\\trestart\\tactive-no-start-ts\\n' "$unit"
  else
    newer=0
    for f in ${pathQs}; do
      [ -f "$f" ] || continue
      mtime=$(stat -c %Y "$f" 2>/dev/null || echo 0)
      if [ "$mtime" -gt "$start_epoch" ]; then newer=1; break; fi
    done
    if [ "$newer" = "1" ]; then
      printf '%s\\trestart\\tinput-newer\\n' "$unit"
    else
      printf '%s\\tadopt\\tok\\n' "$unit"
    fi
  fi
    ;;
  esac
fi`;
  });
  return `set -euo pipefail
${blocks.join("\n")}
`;
}

export function parseUnitRuntimeStampBootstrapProbeStdout(
  stdout: string,
): Record<string, { action: "adopt" | "restart"; reason: string }> {
  const out: Record<string, { action: "adopt" | "restart"; reason: string }> = {};
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [unit, action, reason] = trimmed.split("\t");
    if (!unit || (action !== "adopt" && action !== "restart")) continue;
    out[unit] = { action, reason: reason ?? "" };
  }
  return out;
}

/** Probe units missing stamps — validates process start vs config mtimes for bootstrap adoption. */
export async function readRemoteUnitRuntimeBootstrapDecisions(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  units: readonly { unit: string; paths: readonly string[] }[],
): Promise<Record<string, { action: "adopt" | "restart"; reason: string }>> {
  if (units.length === 0) return {};
  const script = renderUnitRuntimeStampBootstrapProbeScript(units);
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: script,
    timeoutMs: 120_000,
  });
  if (res.code !== 0) {
    throw new Error(
      `Failed to probe unit runtime bootstrap (exit ${res.code}): ${res.stderr || res.stdout}`.trim(),
    );
  }
  return parseUnitRuntimeStampBootstrapProbeStdout(res.stdout);
}

/** Write systemd unit files on the host (docker e2e harness — matches prod paths before stamp bootstrap). */
export function renderEnsureUnitFilesOnHostShell(files: Record<string, string>): string {
  const writes: string[] = [];
  for (const [path, content] of Object.entries(files)) {
    if (!path.startsWith(`${SYSTEMD_DIR}/`) || !path.endsWith(".service")) continue;
    const dir = path.replace(/\/[^/]+$/, "");
    const b64 = Buffer.from(content, "utf8").toString("base64");
    const pathQ = shellQuotePath(path);
    const dirQ = shellQuotePath(dir);
    const b64Q = shellQuotePath(b64);
    writes.push(
      `if [ ! -f ${pathQ} ] || ! printf '%s' ${b64Q} | base64 -d | cmp -s - ${pathQ}; then
  mkdir -p ${dirQ}
  printf '%s' ${b64Q} | base64 -d > ${pathQ}
fi`,
    );
  }
  if (writes.length === 0) return "";
  return `set -euo pipefail
${writes.join("\n")}
`;
}

export function renderRuntimeStampWriteShellForUnits(
  units: readonly string[],
  runtimeStampByUnit?: Record<string, { stampPath: string; fingerprint: string }>,
): string {
  if (!runtimeStampByUnit || units.length === 0) return "";
  const targets = units
    .map((u) => runtimeStampByUnit[u])
    .filter((t): t is { stampPath: string; fingerprint: string } => t != null);
  return renderWriteAdoptedUnitRuntimeStampsShell(targets);
}

export function renderWriteAdoptedUnitRuntimeStampsShell(
  targets: readonly { stampPath: string; fingerprint: string }[],
): string {
  if (targets.length === 0) return "";
  const writes = targets
    .map((t) => {
      const dirQ = shellQuotePath(t.stampPath.replace(/\/[^/]+$/, ""));
      const stampQ = shellQuotePath(t.stampPath);
      const shaQ = shellQuotePath(t.fingerprint);
      return `mkdir -p ${dirQ}
printf '%s\\n' ${shaQ} > ${stampQ}`;
    })
    .join("\n");
  return `${writes}\n`;
}

export function unitsForChangedExitPath(
  path: string,
  changed: Set<string>,
  renderCtx: RelayRenderContext | undefined,
  config: RelayPairConfig | undefined,
  secrets: RelayPairSecrets | undefined,
): string[] {
  const unitFromSystemd = systemdUnitFromUnitFilePath(path);
  if (unitFromSystemd) {
    if (skipServiceWhenTimerAlsoChanged(path, changed)) return [];
    if (renderCtx && exitSidecarUnitsExcludedFromPhaseRestart(renderCtx).has(unitFromSystemd)) {
      return [];
    }
    return [unitFromSystemd];
  }
  const installScript = sidecarInstallScriptPathForContext(renderCtx);
  if (path === installScript) {
    return sidecarInstallScriptConsumerUnits(renderCtx);
  }
  if (!renderCtx) {
    const legacySlot = legacyExitSidecarSlotForPath(path);
    if (!legacySlot) return [];
    const legacyMain =
      legacySlot === "selfsteal"
        ? `${exitSidecarDir(undefined, "selfsteal")}/Caddyfile`
        : exitSidecarConfigPath(undefined, legacySlot, legacySlot === "hy2" || legacySlot === "hy2b" ? "yaml" : "json");
    if (path === legacyMain) return [];
    return [legacyExitSidecarUnitForSlot(legacySlot)];
  }
  const slot = exitSidecarSlotForPath(path, renderCtx);
  if (!slot) return [];
  if (slot === "selfsteal") {
    return [renderCtx.exit.systemd.sidecarSelfsteal];
  }
  if (
    config &&
    secrets &&
    (slot === "hy2" || slot === "hy2b" || slot === "tuic" || slot === "vision" || slot === "xrayExit")
  ) {
    if (
      isExitSidecarMainConfigPath(path, renderCtx, {
        includeVision: shouldRenderVisionSidecar(config, secrets),
        includeExitXray: shouldRenderExitXraySidecar(config, secrets),
      })
    ) {
      return [];
    }
    return [exitSidecarSystemdUnit(renderCtx, slot)];
  }
  return [];
}

/** Rollback must restart every exit sidecar touched by restored files (no phase exclusions). */
export function exitRollbackRestartUnitsForChangedPaths(
  changed: Set<string>,
  opts?: {
    backboneActive?: "v4" | "v6";
    xrayTieredBackbone?: boolean;
    renderCtx?: RelayRenderContext;
    config?: RelayPairConfig;
    secrets?: RelayPairSecrets;
  },
): string[] {
  const renderCtx = opts?.renderCtx;
  const config = opts?.config;
  const secrets = opts?.secrets;
  const vision = config && secrets ? shouldRenderVisionSidecar(config, secrets) : false;
  const exitXray = config && secrets ? shouldRenderExitXraySidecar(config, secrets) : false;
  const units = new Set<string>();

  const addSidecarSlot = (slot: ExitSidecarSlot) => {
    if (renderCtx) {
      if (slot === "selfsteal") units.add(renderCtx.exit.systemd.sidecarSelfsteal);
      else if (slot === "hy2" || slot === "hy2b" || slot === "tuic" || slot === "vision" || slot === "xrayExit") {
        if (slot === "vision" && !vision) return;
        if (slot === "xrayExit" && !exitXray) return;
        units.add(exitSidecarSystemdUnit(renderCtx, slot));
      }
    } else {
      if (slot === "vision" && !vision) return;
      if (slot === "xrayExit" && !exitXray) return;
      units.add(legacyExitSidecarUnitForSlot(slot));
    }
  };

  for (const p of changed) {
    const systemdUnit = systemdUnitFromUnitFilePath(p);
    if (systemdUnit) {
      if (!skipServiceWhenTimerAlsoChanged(p, changed)) units.add(systemdUnit);
      continue;
    }
    if (p === sidecarInstallScriptPathForContext(renderCtx)) {
      for (const u of sidecarInstallScriptConsumerUnits(renderCtx)) units.add(u);
      continue;
    }
    if (renderCtx) {
      const slot = exitSidecarSlotForPath(p, renderCtx);
      if (slot) {
        addSidecarSlot(slot);
        continue;
      }
    } else {
      const slot = legacyExitSidecarSlotForPath(p);
      if (slot) {
        addSidecarSlot(slot);
        continue;
      }
    }
    for (const u of unitsForChangedExitPath(p, changed, renderCtx, config, secrets)) {
      units.add(u);
    }
  }
  return [...units];
}

export function renderClearUnitRuntimeStampShell(
  units: readonly string[],
  renderCtx: RelayRenderContext | undefined,
): string {
  if (units.length === 0) return "";
  const lines = units.map((u) => {
    const stamp = unitRuntimeStampPath(renderCtx, u);
    const q = `'${stamp.replace(/'/g, "'\\''")}'`;
    return `rm -f ${q}`;
  });
  return `${lines.join("\n")}\n`;
}

export function renderRestoreUnitRuntimeStampShell(stampsByPath: Record<string, string | null>): string {
  const lines: string[] = [];
  for (const [stampPath, value] of Object.entries(stampsByPath)) {
    const q = `'${stampPath.replace(/'/g, "'\\''")}'`;
    if (value == null || value === "") {
      lines.push(`rm -f ${q}`);
    } else {
      const body = `'${value.replace(/'/g, "'\\''")}'`;
      lines.push(`printf '%s\\n' ${body} > ${q}`);
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export async function readRemoteUnitRuntimeStamps(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  stampPaths: readonly string[],
): Promise<Record<string, string | null>> {
  if (stampPaths.length === 0) return {};
  const blocks = stampPaths
    .map((stampPath) => {
      const stampQ = `'${stampPath.replace(/'/g, "'\\''")}'`;
      return `if [ -f ${stampQ} ]; then tr -d '\\r\\n' < ${stampQ}; printf '\\n'; else echo "__MISSING__"; fi`;
    })
    .join("\n");
  const remoteScript = `set -euo pipefail
${blocks}
`;
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript,
    timeoutMs: 120_000,
  });
  if (res.code !== 0) {
    throw new Error(
      `Failed to read unit runtime stamps (exit ${res.code}): ${res.stderr || res.stdout}`.trim(),
    );
  }
  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const out: Record<string, string | null> = {};
  for (let i = 0; i < stampPaths.length; i++) {
    const line = lines[i];
    out[stampPaths[i]!] = line === "__MISSING__" || !line ? null : line;
  }
  return out;
}

export type UnitRuntimeReloadTarget = {
  unit: string;
  fingerprint: string;
  stampPath: string;
};

export function collectExitSidecarReloadSlots(
  renderCtx: RelayRenderContext | undefined,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  materialKeys: Iterable<string>,
): (ManagedExitSidecarSlot | "selfsteal")[] {
  const selfstealDir = exitSidecarDir(renderCtx, "selfsteal");
  const selfstealUnit = exitSidecarSystemdUnit(renderCtx, "selfsteal");
  const keys = materialKeys;
  const slots: (ManagedExitSidecarSlot | "selfsteal")[] = [...managedExitSidecarSlots(config, secrets)];
  if (
    [...keys].some((p) => p === `${selfstealDir}/Caddyfile` || p === `${SYSTEMD_DIR}/${selfstealUnit}`)
  ) {
    slots.push("selfsteal");
  }
  return slots;
}

export function planExitSidecarUnitReloads(opts: {
  renderCtx: RelayRenderContext | undefined;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  digestByPath: Record<string, string | null>;
  remoteStampByPath: Record<string, string | null>;
  pathKeys: Iterable<string>;
  changedPaths?: Set<string>;
  force?: boolean;
  bootstrapByUnit?: Record<string, { action: "adopt" | "restart"; reason: string }>;
}): { restart: UnitRuntimeReloadTarget[]; adopt: UnitRuntimeReloadTarget[] } {
  const pathKeys = [...opts.pathKeys];
  const restart: UnitRuntimeReloadTarget[] = [];
  const adopt: UnitRuntimeReloadTarget[] = [];
  const slots = collectExitSidecarReloadSlots(opts.renderCtx, opts.config, opts.secrets, pathKeys);
  for (const slot of slots) {
    const unit = exitSidecarSystemdUnit(opts.renderCtx, slot);
    if (RELAY_PROTECTED_SYSTEMD_UNITS.has(unit)) continue;
    const inputPaths = runtimeInputPathsForExitSidecarUnit(
      slot,
      opts.renderCtx,
      opts.config,
      opts.secrets,
      pathKeys,
    );
    const fingerprint = computeUnitRuntimeFingerprintFromDigests(inputPaths, (p) => opts.digestByPath[p] ?? null);
    const stampPath = unitRuntimeStampPath(opts.renderCtx, unit);
    const remote = opts.remoteStampByPath[stampPath] ?? null;
    const touched = Boolean(
      opts.changedPaths &&
        (inputPaths.some((p) => opts.changedPaths!.has(p)) ||
          (opts.changedPaths!.has(sidecarInstallScriptPathForContext(opts.renderCtx)) &&
            (slot === "hy2" || slot === "hy2b" || slot === "selfsteal"))),
    );
    const bootstrap =
      remote === null && !touched && !opts.force && canBootstrapUnitRuntimeStamp(inputPaths, opts.digestByPath)
        ? (opts.bootstrapByUnit?.[unit]?.action ?? null)
        : null;
    const action = classifyUnitRuntimeStampAction({
      remote,
      fingerprint,
      touched,
      force: opts.force,
      bootstrap,
    });
    if (action === "restart") {
      restart.push({ unit, fingerprint, stampPath });
    } else if (action === "adopt") {
      adopt.push({ unit, fingerprint, stampPath });
    }
  }
  return { restart, adopt };
}

export async function planExitSidecarUnitReloadsFromRemote(opts: {
  sshExec: SshExecFn;
  exitTarget: ProfileSshTarget;
  renderCtx: RelayRenderContext | undefined;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  pathKeys: Iterable<string>;
  changedPaths?: Set<string>;
}): Promise<{ restart: UnitRuntimeReloadTarget[]; adopt: UnitRuntimeReloadTarget[] }> {
  const pathKeys = [...opts.pathKeys];
  const slots = collectExitSidecarReloadSlots(opts.renderCtx, opts.config, opts.secrets, pathKeys);
  const allPaths = new Set<string>();
  for (const slot of slots) {
    for (const p of runtimeInputPathsForExitSidecarUnit(
      slot,
      opts.renderCtx,
      opts.config,
      opts.secrets,
      pathKeys,
    )) {
      allPaths.add(p);
    }
  }
  const digestByPath = await readRemoteSha256HexByPath(opts.sshExec, opts.exitTarget, [...allPaths]);
  const stampPaths = slots.map((slot) =>
    unitRuntimeStampPath(opts.renderCtx, exitSidecarSystemdUnit(opts.renderCtx, slot)),
  );
  const remoteStampByPath = await readRemoteUnitRuntimeStamps(opts.sshExec, opts.exitTarget, stampPaths);
  const bootstrapCandidates = slots
    .map((slot) => {
      const unit = exitSidecarSystemdUnit(opts.renderCtx, slot);
      const stampPath = unitRuntimeStampPath(opts.renderCtx, unit);
      const remote = remoteStampByPath[stampPath] ?? null;
      const inputPaths = runtimeInputPathsForExitSidecarUnit(
        slot,
        opts.renderCtx,
        opts.config,
        opts.secrets,
        pathKeys,
      );
      const touched = Boolean(opts.changedPaths?.size && inputPaths.some((p) => opts.changedPaths!.has(p)));
      if (remote === null && !touched && canBootstrapUnitRuntimeStamp(inputPaths, digestByPath)) {
        return {
          unit,
          paths: runtimePathsPresentOnHost(inputPaths, digestByPath),
        };
      }
      return null;
    })
    .filter((row): row is { unit: string; paths: string[] } => row != null);
  const bootstrapByUnit = await readRemoteUnitRuntimeBootstrapDecisions(
    opts.sshExec,
    opts.exitTarget,
    bootstrapCandidates,
  );
  return planExitSidecarUnitReloads({
    renderCtx: opts.renderCtx,
    config: opts.config,
    secrets: opts.secrets,
    digestByPath,
    remoteStampByPath,
    pathKeys,
    changedPaths: opts.changedPaths,
    bootstrapByUnit,
  });
}

export async function exitSidecarRuntimeNeedsReconciliation(opts: {
  sshExec: SshExecFn;
  exitTarget: ProfileSshTarget;
  renderCtx: RelayRenderContext;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  pathKeys: Iterable<string>;
  changedPaths?: Set<string>;
  force?: boolean;
}): Promise<boolean> {
  if (opts.force) return true;
  const plans = await planExitSidecarUnitReloadsFromRemote(opts);
  return plans.restart.length > 0;
}

export async function writeAdoptedUnitRuntimeStampsOnHost(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  adopted: readonly UnitRuntimeReloadTarget[],
): Promise<void> {
  if (adopted.length === 0) return;
  const script = renderWriteAdoptedUnitRuntimeStampsShell(
    adopted.map((a) => ({ stampPath: a.stampPath, fingerprint: a.fingerprint })),
  );
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: script,
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    throw new Error(
      `Failed to write adopted unit runtime stamps (exit ${res.code}): ${res.stderr || res.stdout}`.trim(),
    );
  }
}

export function backboneUnitsForRuntimeReconciliation(
  side: "entry" | "exit",
  renderCtx: RelayRenderContext,
  config: RelayPairConfig,
  xrayTieredBackbone: boolean,
): string[] {
  const layout = backboneLayout(renderCtx);
  const entrySd = renderCtx.entry.systemd;
  const exitSd = renderCtx.exit.systemd;
  if (xrayTieredBackbone) {
    if (side === "entry") {
      return [layout.backboneUnit, layout.backboneUdpBridgeUnit, layout.backboneWatchdogUnit];
    }
    const units = [layout.xrayExitUnit, layout.backboneUdpExitUnit];
    if (tieredIsolatedSkipsRuexit(config)) return units;
    return [...units, exitSd.exitRuexitFw];
  }
  if (side === "entry") return [entrySd.entryRelay];
  return [exitSd.exitRelay, exitSd.backboneWatch];
}

export async function backboneRuntimeNeedsReconciliation(opts: {
  sshExec: SshExecFn;
  entryTarget: ProfileSshTarget;
  exitTarget: ProfileSshTarget;
  renderCtx: RelayRenderContext;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  pathKeys: Iterable<string>;
  xrayTieredBackbone: boolean;
  force?: boolean;
}): Promise<boolean> {
  if (opts.force) return true;
  const pathKeys = opts.pathKeys;
  for (const side of ["entry", "exit"] as const) {
    const units = backboneUnitsForRuntimeReconciliation(
      side,
      opts.renderCtx,
      opts.config,
      opts.xrayTieredBackbone,
    );
    if (units.length === 0) continue;
    const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
      sshExec: opts.sshExec,
      target: side === "entry" ? opts.entryTarget : opts.exitTarget,
      side,
      renderCtx: opts.renderCtx,
      config: opts.config,
      secrets: opts.secrets,
      units,
      pathKeys,
      changedPaths: new Set(),
    });
    if (filtered.units.length > 0) return true;
  }
  return false;
}

function exitSidecarSlotForUnit(
  renderCtx: RelayRenderContext,
  unit: string,
): (ManagedExitSidecarSlot | "selfsteal") | null {
  if (renderCtx.exit.systemd.sidecarSelfsteal === unit) return "selfsteal";
  for (const slot of ["hy2", "hy2b", "tuic", "vision", "xrayExit"] as const) {
    if (exitSidecarSystemdUnit(renderCtx, slot) === unit) return slot;
  }
  return null;
}

export async function filterRestartUnitsByRemoteRuntimeStamp(opts: {
  sshExec: SshExecFn;
  target: ProfileSshTarget;
  side: "entry" | "exit";
  renderCtx: RelayRenderContext | undefined;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  units: string[];
  pathKeys: Iterable<string>;
  changedPaths: Set<string>;
  force?: boolean;
}): Promise<{
  units: string[];
  adopted: UnitRuntimeReloadTarget[];
  decisions: UnitRuntimeStampDecision[];
  runtimeStampByUnit: Record<string, { stampPath: string; fingerprint: string }>;
}> {
  const managedUnits = opts.units.filter((u) => !RELAY_PROTECTED_SYSTEMD_UNITS.has(u));
  if (managedUnits.length === 0) {
    return { units: [], adopted: [], decisions: [], runtimeStampByUnit: {} };
  }
  const pathKeys = [...opts.pathKeys];
  const inputByUnit = new Map<string, string[]>();
  for (const unit of managedUnits) {
    const sidecarSlot = opts.renderCtx && opts.side === "exit" ? exitSidecarSlotForUnit(opts.renderCtx, unit) : null;
    const paths =
      sidecarSlot && opts.renderCtx
        ? runtimeInputPathsForExitSidecarUnit(
            sidecarSlot,
            opts.renderCtx,
            opts.config,
            opts.secrets,
            pathKeys,
          )
        : runtimeInputPathsForRelayBackboneUnit(opts.side, unit, opts.renderCtx, pathKeys, opts.config);
    inputByUnit.set(unit, paths);
  }
  const allPaths = [...new Set([...inputByUnit.values()].flat())];
  const digestByPath = await readRemoteSha256HexByPath(opts.sshExec, opts.target, allPaths);
  const stampPaths = managedUnits.map((u) => unitRuntimeStampPath(opts.renderCtx, u));
  const remoteStamps = await readRemoteUnitRuntimeStamps(opts.sshExec, opts.target, stampPaths);
  const bootstrapCandidates: { unit: string; paths: string[] }[] = [];
  const decisions: UnitRuntimeStampDecision[] = [];
  for (const unit of managedUnits) {
    const paths = inputByUnit.get(unit) ?? [];
    const fingerprint = computeUnitRuntimeFingerprintFromDigests(paths, (p) => digestByPath[p] ?? null);
    const stampPath = unitRuntimeStampPath(opts.renderCtx, unit);
    const remote = remoteStamps[stampPath] ?? null;
    const touched = paths.some((p) => opts.changedPaths.has(p));
    if (remote === null && !touched && !opts.force && canBootstrapUnitRuntimeStamp(paths, digestByPath)) {
      bootstrapCandidates.push({ unit, paths: runtimePathsPresentOnHost(paths, digestByPath) });
    }
  }
  const bootstrapByUnit = await readRemoteUnitRuntimeBootstrapDecisions(
    opts.sshExec,
    opts.target,
    bootstrapCandidates,
  );
  const runtimeStampByUnit: Record<string, { stampPath: string; fingerprint: string }> = {};
  const needRestart: string[] = [];
  const adopted: UnitRuntimeReloadTarget[] = [];
  for (const unit of managedUnits) {
    const paths = inputByUnit.get(unit) ?? [];
    const fingerprint = computeUnitRuntimeFingerprintFromDigests(paths, (p) => digestByPath[p] ?? null);
    const stampPath = unitRuntimeStampPath(opts.renderCtx, unit);
    const remote = remoteStamps[stampPath] ?? null;
    const touched = paths.some((p) => opts.changedPaths.has(p));
    const bootstrap =
      remote === null && !touched && !opts.force && canBootstrapUnitRuntimeStamp(paths, digestByPath)
        ? (bootstrapByUnit[unit]?.action ?? null)
        : null;
    const action = classifyUnitRuntimeStampAction({
      remote,
      fingerprint,
      touched,
      force: opts.force,
      bootstrap,
    });
    const reason =
      action === "adopt"
        ? (bootstrapByUnit[unit]?.reason ?? "bootstrap")
        : action === "restart"
          ? touched
            ? "touched"
            : opts.force
              ? "force"
              : remote === null
                ? (bootstrapByUnit[unit]?.reason ?? "missing-stamp")
                : "fingerprint-mismatch"
          : undefined;
    decisions.push({ unit, action, fingerprint, stampPath, reason });
    if (action === "restart") {
      needRestart.push(unit);
      runtimeStampByUnit[unit] = { stampPath, fingerprint };
    } else if (action === "adopt") {
      adopted.push({ unit, fingerprint, stampPath });
    }
  }
  return { units: needRestart, adopted, decisions, runtimeStampByUnit };
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function appendUnitRuntimeStampWrites(
  restartScript: string,
  targets: readonly { unit: string; fingerprint: string; stampPath: string }[],
): string {
  if (targets.length === 0) return restartScript;
  const writes = targets
    .map((t) => {
      const dirQ = shellQuoteSingle(t.stampPath.replace(/\/[^/]+$/, ""));
      const stampQ = shellQuoteSingle(t.stampPath);
      const shaQ = shellQuoteSingle(t.fingerprint);
      return `mkdir -p ${dirQ}
printf '%s\\n' ${shaQ} > ${stampQ}`;
    })
    .join("\n");
  return `${restartScript}\n${writes}\n`;
}