import type { Database } from "bun:sqlite";
import { sha256Hex } from "../vpn/sshSftp";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";

type SftpUploadFn = ReturnType<typeof buildSftpUploadFn>;
import { wrapPhaseScriptWithErrTrap } from "./relayApplyErrors";
import type { RelayRenderContext } from "./relayRenderContext";
import { sequentialSidecarReloadRuntimeScriptPath, sidecarReloadScriptPath } from "./relayRenderContext";
import type { HopRoutingProfile } from "./chainRoutingCompile";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import {
  buildExitSidecarConfigUploadFiles,
  exitSidecarAppliedStampPath,
  readRemoteAppliedStampByConfigPath,
  readRemoteSha256HexByPath,
} from "./relayRoutingExitApply";
import {
  exitSidecarSystemdUnit,
  managedExitSidecarSlots,
  planExitSidecarUnitReloadsFromRemote,
  writeAdoptedUnitRuntimeStampsOnHost,
  unitRuntimeStampPath,
  type ManagedExitSidecarSlot,
} from "./relayUnitRuntimeApply";
import {
  exitSidecarConfigPath,
  exitSidecarDir,
  parseSidecarReloadScriptMarkers,
  renderExitSidecarAuthFiles,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
  type SidecarReloadTarget,
} from "./relaySidecarAuth";

const defaultSftpUpload = buildSftpUploadFn();

export type PairExitSidecarApplyResult = {
  reloadedUnits: string[];
  skippedUnits: string[];
  ranSubsBuild: boolean;
};

export type SidecarListenCheck = {
  tcp: number[];
  udp: number[];
};

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sidecarConfigPaths(
  renderCtx: RelayRenderContext | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  const paths = [
    exitSidecarConfigPath(renderCtx, "hy2", "yaml"),
    exitSidecarConfigPath(renderCtx, "hy2b", "yaml"),
    exitSidecarConfigPath(renderCtx, "tuic", "json"),
  ];
  if (includeVision) {
    paths.push(exitSidecarConfigPath(renderCtx, "vision", "json"));
  }
  if (includeExitXray) {
    paths.push(exitSidecarConfigPath(renderCtx, "xrayExit", "json"));
  }
  return paths;
}

/** Best-effort client listener ports for post-restart readiness probes. */
export function listenChecksForSidecarConfig(configPath: string, content: string): SidecarListenCheck {
  const tcp: number[] = [];
  const udp: number[] = [];
  if (configPath.endsWith(".yaml")) {
    const m = content.match(/^listen:\s*:?(\d+)\s*$/m);
    if (m) udp.push(Number(m[1]));
    return { tcp, udp };
  }
  if (configPath.endsWith(".json")) {
    try {
      const doc = JSON.parse(content) as {
        inbounds?: { listen?: string; listen_port?: number; port?: number; network?: string }[];
      };
      for (const inb of doc.inbounds ?? []) {
        const port = inb.listen_port ?? inb.port;
        if (typeof port !== "number") continue;
        const host = inb.listen ?? "";
        if (host !== "" && host !== "::" && host !== "0.0.0.0" && !host.startsWith("127.")) {
          continue;
        }
        const net = (inb.network ?? "tcp").toLowerCase();
        if (net.includes("udp")) udp.push(port);
        if (net.includes("tcp") || net === "tcp") tcp.push(port);
        if (!net.includes("udp") && !net.includes("tcp")) tcp.push(port);
      }
    } catch {
      /* ignore parse errors; rely on systemctl is-active only */
    }
  }
  return { tcp, udp };
}

function mainConfigPathForSlot(
  renderCtx: RelayRenderContext | undefined,
  slot: ManagedExitSidecarSlot,
): string {
  const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
  return exitSidecarConfigPath(renderCtx, slot, ext);
}

/** sing-box sidecars do not honor reload-only via try-reload-or-restart on production hosts. */
export function sidecarUnitRequiresHardRestart(unit: string): boolean {
  return /tuic|vision|vless-vision/.test(unit);
}

export function renderSequentialSidecarReloadScript(
  reloadTargets: (SidecarReloadTarget & {
    listen?: SidecarListenCheck;
    unitStampPath?: string;
    unitFingerprint?: string;
  })[],
): string {
  if (reloadTargets.length === 0) {
    return `#!/bin/bash
set -euo pipefail
exit 0
`;
  }
  const waitBlock = (unitQ: string, listen?: SidecarListenCheck) => {
    const lines = [
      `if ! systemctl is-active --quiet ${unitQ}; then`,
      `  echo "unit ${unitQ} not active after restart" >&2`,
      `  journalctl -u ${unitQ} --no-pager -n 20 -o cat >&2 || true`,
      `  exit 1`,
      `fi`,
    ];
    if (listen && (listen.tcp.length > 0 || listen.udp.length > 0)) {
      const portChecks: string[] = [];
      for (const p of listen.tcp) {
        portChecks.push(`ss -ltnH 2>/dev/null | grep -qE ':${p}([[:space:]]|$)'`);
      }
      for (const p of listen.udp) {
        portChecks.push(`ss -lunH 2>/dev/null | grep -qE ':${p}([[:space:]]|$)'`);
      }
      lines.unshift(
        `for _w in $(seq 1 30); do`,
        `  if ${portChecks.join(" && ")}; then break; fi`,
        `  sleep 0.2`,
        `done`,
        `if ! ${portChecks.join(" && ")}; then`,
        `  echo "listen check failed for ${unitQ}" >&2`,
        `  journalctl -u ${unitQ} --no-pager -n 20 -o cat >&2 || true`,
        `  exit 1`,
        `fi`,
      );
    } else {
      lines.unshift(
        `for _w in $(seq 1 30); do`,
        `  if systemctl is-active --quiet ${unitQ}; then break; fi`,
        `  sleep 0.2`,
        `done`,
      );
    }
    return lines.join("\n");
  };

  const restartBlocks = reloadTargets
    .map((target) => {
      const unitQ = shellQuoteSingle(target.unit);
      const stampQ = shellQuoteSingle(`${target.configPath}.applied-sha256`);
      const shaQ = shellQuoteSingle(target.configSha256);
      const wait = waitBlock(unitQ, target.listen);
      const unitStampLines =
        target.unitStampPath && target.unitFingerprint
          ? `mkdir -p $(dirname ${shellQuoteSingle(target.unitStampPath)})
    printf '%s\\n' ${shellQuoteSingle(target.unitFingerprint)} > ${shellQuoteSingle(target.unitStampPath)}`
          : "";
      const restartCmd = sidecarUnitRequiresHardRestart(target.unit)
        ? `systemctl restart ${unitQ}`
        : `systemctl try-reload-or-restart ${unitQ} || systemctl restart ${unitQ}`;
      return `if systemctl cat ${unitQ} >/dev/null 2>&1; then
  if ${restartCmd}; then
    ${wait}
    printf '%s\\n' ${shaQ} > ${stampQ}${unitStampLines ? `\n    ${unitStampLines}` : ""}
    echo "RESTARTED ${target.unit}"
  else
    echo "systemctl reload failed for ${target.unit}" >&2
    exit 1
  fi
else
  echo "SKIPPED_MISSING ${target.unit}" >&2
  exit 1
fi`;
    })
    .join("\n");

  return `#!/bin/bash
set -euo pipefail
${restartBlocks}
`;
}

export function allSidecarUnitNames(
  renderCtx: RelayRenderContext | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  if (!renderCtx) {
    const units = [
      exitSidecarSystemdUnit(undefined, "hy2"),
      exitSidecarSystemdUnit(undefined, "hy2b"),
      exitSidecarSystemdUnit(undefined, "tuic"),
    ];
    if (includeVision) units.push(exitSidecarSystemdUnit(undefined, "vision"));
    if (includeExitXray) units.push(exitSidecarSystemdUnit(undefined, "xrayExit"));
    return units;
  }
  const sd = renderCtx.exit.systemd;
  const units = [sd.sidecarHy2, sd.sidecarHy2b, sd.sidecarTuic];
  if (includeVision) units.push(sd.sidecarVision);
  if (includeExitXray) units.push(sd.sidecarXrayExit);
  return units;
}

export async function applyPairExitSidecarReload(opts: {
  db: Database;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  renderCtx: RelayRenderContext | undefined;
  exitTarget: ProfileSshTarget;
  exitConn: {
    host: string;
    port: number;
    user: string;
    credential: Parameters<typeof defaultSftpUpload>[0]["credential"];
    timeoutMs?: number;
  };
  sshExec: SshExecFn;
  sidecarSubs: { token: string; disabled: boolean }[];
  entryRouting?: HopRoutingProfile | null;
  exitRouting?: HopRoutingProfile | null;
  runSubsBuild: boolean;
  dockerE2e: boolean;
  sftpUpload?: SftpUploadFn;
  material: Record<string, string>;
  changedPaths?: Set<string>;
  /** Subscriber-only apply: sidecar auth changed but unit-runtime stamp plans may still skip hy2. */
  subscriberApply?: boolean;
}): Promise<PairExitSidecarApplyResult> {
  const sftpUpload = opts.sftpUpload ?? defaultSftpUpload;
  const reloadScriptPath = opts.renderCtx
    ? sidecarReloadScriptPath(opts.renderCtx)
    : "/usr/local/sbin/vpn-relay-reload-sidecars.sh";
  const buildExitSubs = opts.runSubsBuild
    ? `
  if [ -x /usr/local/bin/vpn-subs-build-exit ]; then
    /usr/local/bin/vpn-subs-build-exit
  fi`
    : "";

  const includeVision = shouldRenderVisionSidecar(opts.config, opts.secrets);
  const includeExitXray = shouldRenderExitXraySidecar(opts.config, opts.secrets);

  const rendered = renderExitSidecarAuthFiles({
    config: opts.config,
    secrets: opts.secrets,
    subscribers: opts.sidecarSubs,
    ctx: opts.renderCtx,
    entryRouting: opts.entryRouting,
    exitRouting: opts.exitRouting,
  });

  const material = { ...opts.material, ...rendered };
  const configPaths = sidecarConfigPaths(opts.renderCtx, includeVision, includeExitXray);
  const uploadFiles = buildExitSidecarConfigUploadFiles(configPaths, rendered);
  if (opts.dockerE2e) {
    const isolatedHy2 = exitSidecarConfigPath(opts.renderCtx, "hy2", "yaml");
    const raw = rendered[isolatedHy2] ?? material[isolatedHy2];
    if (raw) {
      const hy2Dir = exitSidecarDir(opts.renderCtx, "hy2");
      const legacyHy2 = raw
        .replace(/^listen: .*/m, "listen: :443")
        .replaceAll(`${hy2Dir}/`, "/opt/vpn-manager/test-hy2/");
      uploadFiles.push({
        remotePath: "/opt/vpn-manager/test-hy2/config.yaml",
        content: legacyHy2,
        mode: 0o644,
      });
    }
  }
  const allUnits = allSidecarUnitNames(opts.renderCtx, includeVision, includeExitXray);

  const pathKeys = Object.keys(material);
  const localDigestByPath = Object.fromEntries(
    uploadFiles.map((f) => [f.remotePath, sha256Hex(f.content)]),
  );
  const configRemotePaths = uploadFiles.map((f) => f.remotePath);
  const remoteConfigDigestByPath =
    configRemotePaths.length > 0
      ? await readRemoteSha256HexByPath(opts.sshExec, opts.exitTarget, configRemotePaths)
      : {};
  const legacyHy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
  const dockerLegacySubscriberHy2Restart =
    opts.dockerE2e && opts.subscriberApply === true && !opts.renderCtx;
  const filesToUpload = uploadFiles.filter((f) => {
    const localSha = localDigestByPath[f.remotePath]!;
    const remoteSha = remoteConfigDigestByPath[f.remotePath] ?? null;
    return remoteSha !== localSha;
  });
  if (dockerLegacySubscriberHy2Restart) {
    const legacyUpload = uploadFiles.find((f) => f.remotePath === legacyHy2Path);
    if (legacyUpload && !filesToUpload.some((f) => f.remotePath === legacyHy2Path)) {
      filesToUpload.push(legacyUpload);
    }
  }
  const dockerLegacyHy2Restart =
    opts.dockerE2e &&
    !opts.renderCtx &&
    filesToUpload.some((f) => f.remotePath === legacyHy2Path);

  if (filesToUpload.length > 0) {
    await sftpUpload(opts.exitConn, filesToUpload, opts.sshExec, { parallelVerify: true });
  }

  const { restart: unitReloadPlans, adopt: sidecarAdoptStamps } =
    await planExitSidecarUnitReloadsFromRemote({
      sshExec: opts.sshExec,
      exitTarget: opts.exitTarget,
      renderCtx: opts.renderCtx,
      config: opts.config,
      secrets: opts.secrets,
      pathKeys,
      changedPaths: opts.changedPaths,
    });
  await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, opts.exitTarget, sidecarAdoptStamps);

  const unitPlanByUnit = new Map(unitReloadPlans.map((p) => [p.unit, p]));
  const withListen = [...unitPlanByUnit.values()].map((plan) => {
    const managedSlot = managedExitSidecarSlots(opts.config, opts.secrets).find(
      (s) => exitSidecarSystemdUnit(opts.renderCtx, s) === plan.unit,
    );
    const slot: ManagedExitSidecarSlot | "selfsteal" =
      managedSlot ??
      (plan.unit === exitSidecarSystemdUnit(opts.renderCtx, "selfsteal") ? "selfsteal" : null);
    if (!slot) {
      throw new Error(`relay sidecar reload: unknown unit ${plan.unit}`);
    }
    const configPath =
      slot === "selfsteal"
        ? `${exitSidecarDir(opts.renderCtx, "selfsteal")}/Caddyfile`
        : mainConfigPathForSlot(opts.renderCtx, slot);
    const configSha256 = localDigestByPath[configPath] ?? sha256Hex(rendered[configPath] ?? material[configPath] ?? "");
    return {
      unit: plan.unit,
      configPath,
      configSha256,
      unitStampPath: plan.stampPath,
      unitFingerprint: plan.fingerprint,
      listen: opts.dockerE2e
        ? undefined
        : listenChecksForSidecarConfig(configPath, rendered[configPath] ?? ""),
    };
  });

  if (dockerLegacySubscriberHy2Restart || dockerLegacyHy2Restart) {
    const legacyUnit = exitSidecarSystemdUnit(undefined, "hy2");
    if (!withListen.some((t) => t.unit === legacyUnit)) {
      const legacyContent =
        uploadFiles.find((f) => f.remotePath === legacyHy2Path)?.content ??
        rendered[exitSidecarConfigPath(undefined, "hy2", "yaml")] ??
        material[legacyHy2Path] ??
        "";
      const configSha256 = sha256Hex(legacyContent);
      withListen.push({
        unit: legacyUnit,
        configPath: legacyHy2Path,
        configSha256,
        unitStampPath: unitRuntimeStampPath(undefined, legacyUnit),
        unitFingerprint: configSha256,
        listen: listenChecksForSidecarConfig(legacyHy2Path, legacyContent),
      });
    }
  }

  const reloadScriptContent = renderSequentialSidecarReloadScript(withListen);
  const runtimeReloadPath = opts.renderCtx
    ? sequentialSidecarReloadRuntimeScriptPath(opts.renderCtx)
    : "/run/vpn-manager/sidecar-reload-seq.sh";
  const runtimeReloadUpload = [{ remotePath: runtimeReloadPath, content: reloadScriptContent, mode: 0o755 }];
  await sftpUpload(opts.exitConn, runtimeReloadUpload, opts.sshExec);

  const legacyHy2Uploaded = filesToUpload.some((f) => f.remotePath === legacyHy2Path);
  const dockerBackfill =
    opts.dockerE2e && !dockerLegacySubscriberHy2Restart && !legacyHy2Uploaded && withListen.length === 0
      ? `
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
fi`
      : "";
  const subsBlock = opts.runSubsBuild ? buildExitSubs : "";
  const runtimeQ = shellQuoteSingle(runtimeReloadPath);
  const seqReloadBlock =
    withListen.length > 0
      ? `if [ ! -f ${runtimeQ} ]; then
  echo "missing sidecar reload script ${runtimeReloadPath}" >&2
  exit 1
fi
bash ${runtimeQ}
`
      : "";
  const reloadRemoteScript = wrapPhaseScriptWithErrTrap(`set -euo pipefail
${seqReloadBlock}${subsBlock}${dockerBackfill}
`);
  if (
    withListen.length > 0 ||
    opts.runSubsBuild ||
    legacyHy2Uploaded ||
    dockerLegacySubscriberHy2Restart ||
    dockerLegacyHy2Restart
  ) {
    const reload = await execSshWithMgmtTunnelFallback(opts.sshExec, opts.exitTarget, {
      remoteScript: reloadRemoteScript,
      timeoutMs: 120_000,
    });
    if (reload.code !== 0) {
      throw new Error(
        `Exit sidecar reload failed (exit ${reload.code}): ${reload.stderr || reload.stdout}`.trim(),
      );
    }
    const markers = parseSidecarReloadScriptMarkers(`${reload.stdout}\n${reload.stderr}`);
    const planned = new Set(withListen.map((t) => t.unit));
    for (const unit of planned) {
      if (!markers.restartedUnits.includes(unit)) {
        throw new Error(
          `Exit sidecar reload planned restart for ${unit} but no RESTARTED marker (stdout: ${reload.stdout.trim()})`,
        );
      }
    }
    return {
      reloadedUnits: markers.restartedUnits.filter((u) => planned.has(u)),
      skippedUnits: [...markers.skippedUnits, ...allUnits.filter((u) => !markers.restartedUnits.includes(u))],
      ranSubsBuild: opts.runSubsBuild && (withListen.length > 0 || legacyHy2Uploaded),
    };
  }

  return {
    reloadedUnits: [],
    skippedUnits: allUnits,
    ranSubsBuild: false,
  };
}