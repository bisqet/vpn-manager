import { createHash } from "node:crypto";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { sha256Hex } from "../vpn/sshSftp";
import type { RelayRenderContext } from "./relayRenderContext";
import { backboneStateDir } from "./relayRenderContext";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import {
  exitSidecarConfigPath,
  exitSidecarDir,
  type ExitSidecarSlot,
} from "./relaySidecarAuth";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import { shouldRenderExitXraySidecar, shouldRenderVisionSidecar } from "./relaySidecarAuth";

const SYSTEMD_DIR = "/etc/systemd/system";

export function unitRuntimeStampPath(renderCtx: RelayRenderContext | undefined, unit: string): string {
  const base = renderCtx ? `${backboneStateDir(renderCtx)}/unit-runtime` : "/var/lib/vpn-manager-relay/unit-runtime";
  const safe = unit.replace(/[^a-zA-Z0-9@._+-]/g, "_");
  return `${base}/${safe}.applied-sha256`;
}

export function computeUnitRuntimeFingerprint(
  paths: readonly string[],
  material: Record<string, string>,
): string {
  const unique = [...new Set(paths)].sort();
  const h = createHash("sha256");
  for (const p of unique) {
    const content = material[p];
    const digest = content !== undefined ? sha256Hex(content) : "__MISSING__";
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
  renderCtx: RelayRenderContext,
  slot: ManagedExitSidecarSlot | "selfsteal",
): string {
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

export function managedExitSidecarSlots(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): ManagedExitSidecarSlot[] {
  const slots: ManagedExitSidecarSlot[] = ["hy2", "hy2b", "tuic"];
  if (shouldRenderVisionSidecar(config, secrets)) slots.push("vision");
  if (shouldRenderExitXraySidecar(config, secrets)) slots.push("xrayExit");
  return slots;
}

function exitSidecarSlotForPath(path: string, renderCtx: RelayRenderContext): ExitSidecarSlot | null {
  const slots: ExitSidecarSlot[] = ["hy2", "hy2b", "tuic", "vision", "selfsteal", "xrayExit"];
  for (const slot of slots) {
    const dir = exitSidecarDir(renderCtx, slot);
    if (path === dir || path.startsWith(`${dir}/`)) return slot;
  }
  return null;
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
  renderCtx: RelayRenderContext,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  material: Record<string, string>,
): string[] {
  const unit = exitSidecarSystemdUnit(renderCtx, slot);
  const paths: string[] = [`${SYSTEMD_DIR}/${unit}`];
  if (slot === "selfsteal") {
    paths.push(`${exitSidecarDir(renderCtx, "selfsteal")}/Caddyfile`);
  } else {
    const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
    paths.push(exitSidecarConfigPath(renderCtx, slot, ext));
  }
  try {
    const { certPath, keyPath } = requireTuicTlsPaths(secrets, config, renderCtx);
    if (certPath) paths.push(certPath);
    if (keyPath) paths.push(keyPath);
  } catch {
    /* render may omit tls on some adoption paths */
  }
  for (const p of Object.keys(material)) {
    if (p.startsWith(`${exitSidecarDir(renderCtx, slot === "selfsteal" ? "selfsteal" : slot)}/`)) {
      paths.push(p);
    }
  }
  return [...new Set(paths)];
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
  if (!renderCtx) return [];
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

export function planExitSidecarUnitReloads(opts: {
  renderCtx: RelayRenderContext;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  material: Record<string, string>;
  remoteStampByPath: Record<string, string | null>;
  changedPaths?: Set<string>;
}): UnitRuntimeReloadTarget[] {
  const targets: UnitRuntimeReloadTarget[] = [];
  const selfstealDir = exitSidecarDir(opts.renderCtx, "selfsteal");
  const selfstealUnit = exitSidecarSystemdUnit(opts.renderCtx, "selfsteal");
  const slots: (ManagedExitSidecarSlot | "selfsteal")[] = [...managedExitSidecarSlots(opts.config, opts.secrets)];
  if (
    Object.keys(opts.material).some(
      (p) => p === `${selfstealDir}/Caddyfile` || p === `${SYSTEMD_DIR}/${selfstealUnit}`,
    )
  ) {
    slots.push("selfsteal");
  }
  for (const slot of slots) {
    const unit = exitSidecarSystemdUnit(opts.renderCtx, slot);
    const inputPaths = runtimeInputPathsForExitSidecarUnit(
      slot,
      opts.renderCtx,
      opts.config,
      opts.secrets,
      opts.material,
    );
    const fingerprint = computeUnitRuntimeFingerprint(inputPaths, opts.material);
    const stampPath = unitRuntimeStampPath(opts.renderCtx, unit);
    const remote = opts.remoteStampByPath[stampPath] ?? null;
    const touched =
      opts.changedPaths &&
      inputPaths.some((p) => opts.changedPaths!.has(p) || [...opts.changedPaths!].some((c) => c === p));
    if (touched || remote !== fingerprint) {
      targets.push({ unit, fingerprint, stampPath });
    }
  }
  return targets;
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