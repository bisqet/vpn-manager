import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, sha256Hex } from "../vpn/sshSftp";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { findRelayPairForChain } from "../users/userProvisioning";
import type { HopRoutingProfile } from "./chainRoutingCompile";
import { entryHopWantsEarlyTermination } from "./chainRoutingCompile";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import { isRelayPairStopped } from "./relayPairStopGuards";
import { buildRelayRenderContext, sidecarReloadScriptPath } from "./relayRenderContext";
import { listRelaySubscribers } from "./relaySubscriberDb";
import {
  exitSidecarConfigPath,
  renderExitSidecarAuthFiles,
  parseSidecarReloadScriptMarkers,
  renderSidecarReloadScript,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
  type SidecarReloadTarget,
} from "./relaySidecarAuth";
import {
  buildExitSidecarReloadTargetsFromRendered,
  reloadedUnitNames,
  sidecarConfigPaths,
  unitsForConfigPaths,
} from "./relaySidecarReloadPlan";
import { effectiveRelaySftpFileMode } from "./relayRemoteFileMeta";
import { relayPairConfigSchema } from "./types";
import { wrapPhaseScriptWithErrTrap } from "./relayApplyErrors";
import { isIsolatedRelayPair } from "./isolatedRelay";

const defaultSftpUpload = buildSftpUploadFn();

export function exitSidecarAppliedStampPath(configPath: string): string {
  return `${configPath}.applied-sha256`;
}

/** Run the stamp-writing reload script. Docker systemctl is a shim, so activate must not swallow reload failures. */
export function exitSidecarRoutingReloadRemoteScript(reloadScriptPath: string): string {
  const quoted = `'${reloadScriptPath.replace(/'/g, "'\\''")}'`;
  return `set -euo pipefail
if [ -x ${quoted} ]; then
  ${quoted}
fi
`;
}

export function planExitSidecarRoutingReload(opts: {
  uploadFiles: { remotePath: string; content: string }[];
  localDigestByPath: Record<string, string>;
  remoteConfigDigestByPath: Record<string, string | null>;
  remoteAppliedStampByConfigPath: Record<string, string | null>;
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined;
  includeVision: boolean;
  includeExitXray: boolean;
}): {
  filesToUpload: { remotePath: string; content: string }[];
  reloadTargets: SidecarReloadTarget[];
  stampOnlyTargets: SidecarReloadTarget[];
} {
  const filesToUpload: { remotePath: string; content: string }[] = [];
  const reloadConfigPaths: string[] = [];
  const stampOnlyConfigPaths: string[] = [];

  for (const file of opts.uploadFiles) {
    const localSha = opts.localDigestByPath[file.remotePath]!;
    const remoteConfigSha = opts.remoteConfigDigestByPath[file.remotePath] ?? null;
    const remoteStampSha = opts.remoteAppliedStampByConfigPath[file.remotePath] ?? null;
    const configMatches = remoteConfigSha === localSha;
    const stampMatches = remoteStampSha === localSha;
    if (!configMatches) {
      filesToUpload.push(file);
    }
    if (!configMatches) {
      reloadConfigPaths.push(file.remotePath);
    } else if (!stampMatches) {
      stampOnlyConfigPaths.push(file.remotePath);
    }
  }

  const units = unitsForConfigPaths(
    reloadConfigPaths,
    opts.renderCtx,
    opts.includeVision,
    opts.includeExitXray,
  );
  const reloadTargets: SidecarReloadTarget[] = reloadConfigPaths.map((configPath, index) => ({
    unit: units[index]!,
    configPath,
    configSha256: opts.localDigestByPath[configPath]!,
  }));
  const stampUnits = unitsForConfigPaths(
    stampOnlyConfigPaths,
    opts.renderCtx,
    opts.includeVision,
    opts.includeExitXray,
  );
  const stampOnlyTargets: SidecarReloadTarget[] = stampOnlyConfigPaths.map((configPath, index) => ({
    unit: stampUnits[index]!,
    configPath,
    configSha256: opts.localDigestByPath[configPath]!,
  }));

  return { filesToUpload, reloadTargets, stampOnlyTargets };
}

export function buildExitSidecarConfigUploadFiles(
  configPaths: readonly string[],
  rendered: Record<string, string>,
): { remotePath: string; content: string; mode: number }[] {
  return configPaths
    .filter((p) => rendered[p] !== undefined)
    .map((remotePath) => ({
      remotePath,
      content: rendered[remotePath]!,
      mode: effectiveRelaySftpFileMode(remotePath, rendered[remotePath]!),
    }));
}

export { renderExitSidecarReloadScriptForDesiredState } from "./relaySidecarReloadPlan";

export async function readRemoteSha256HexByPath(
  sshExec: SshExecFn,
  exitTarget: Parameters<typeof execSshWithMgmtTunnelFallback>[1],
  remotePaths: readonly string[],
): Promise<Record<string, string | null>> {
  if (remotePaths.length === 0) return {};
  const quoted = remotePaths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const remoteScript = `set -euo pipefail
for p in ${quoted}; do
  if [ -f "$p" ]; then
    sha256sum "$p" | awk '{print $1}'
  else
    echo "__MISSING__"
  fi
done
`;
  const res = await execSshWithMgmtTunnelFallback(sshExec, exitTarget, {
    remoteScript,
    timeoutMs: 120_000,
  });
  if (res.code !== 0) {
    throw new Error(
      `Failed to read remote config checksums (exit ${res.code}): ${res.stderr || res.stdout}`.trim(),
    );
  }
  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const out: Record<string, string | null> = {};
  for (let i = 0; i < remotePaths.length; i++) {
    const line = lines[i];
    out[remotePaths[i]!] = line === "__MISSING__" || !line ? null : line;
  }
  return out;
}

export async function readRemoteAppliedStampByConfigPath(
  sshExec: SshExecFn,
  exitTarget: Parameters<typeof execSshWithMgmtTunnelFallback>[1],
  configPaths: readonly string[],
): Promise<Record<string, string | null>> {
  if (configPaths.length === 0) return {};
  const blocks = configPaths
    .map((configPath) => {
      const stampQ = `'${exitSidecarAppliedStampPath(configPath).replace(/'/g, "'\\''")}'`;
      return `if [ -f ${stampQ} ]; then tr -d '\\r\\n' < ${stampQ}; printf '\\n'; else echo "__MISSING__"; fi`;
    })
    .join("\n");
  const remoteScript = `set -euo pipefail
${blocks}
`;
  const res = await execSshWithMgmtTunnelFallback(sshExec, exitTarget, {
    remoteScript,
    timeoutMs: 120_000,
  });
  if (res.code !== 0) {
    throw new Error(
      `Failed to read remote applied-sha256 stamps (exit ${res.code}): ${res.stderr || res.stdout}`.trim(),
    );
  }
  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const out: Record<string, string | null> = {};
  for (let i = 0; i < configPaths.length; i++) {
    const line = lines[i];
    out[configPaths[i]!] = line === "__MISSING__" || !line ? null : line;
  }
  return out;
}

export type RoutingExitApplyAssessment =
  | { kind: "subscriptions_only"; message: string }
  | { kind: "exit_sidecars"; chainId: number };

export function assessRoutingExitApplyScope(opts: {
  db: Database;
  chainId: number;
}): RoutingExitApplyAssessment {
  const pair = findRelayPairForChain(opts.db, opts.chainId);
  if (!pair) {
    return {
      kind: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  const config = relayPairConfigSchema.parse(JSON.parse(pair.config_json));
  const adoptedLegacy =
    Boolean(config.adoption) && !isIsolatedRelayPair(config) && !config.allocatedPorts;
  if (adoptedLegacy || pair.apply_status !== "applied" || isRelayPairStopped(opts.db, pair.pair_id)) {
    return {
      kind: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  if (!pair.secrets_ciphertext || !pair.secrets_nonce) {
    return {
      kind: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  return { kind: "exit_sidecars", chainId: opts.chainId };
}

export type RoutingExitApplyResult =
  | { ok: true; appliedTo: "subscriptions_only"; message: string }
  | {
      ok: true;
      appliedTo: "subscriptions_and_exit_sidecars";
      reloadedUnits: string[];
      skippedUnits: string[];
    };

export async function applyRoutingProfileToExitSidecars(opts: {
  db: Database;
  masterKey: Uint8Array;
  chainId: number;
  entryRouting: HopRoutingProfile | null;
  exitRouting: HopRoutingProfile | null;
  sshExec?: SshExecFn;
}): Promise<RoutingExitApplyResult> {
  const scope = assessRoutingExitApplyScope({ db: opts.db, chainId: opts.chainId });
  if (scope.kind === "subscriptions_only") {
    return {
      ok: true,
      appliedTo: "subscriptions_only",
      message: scope.message,
    };
  }

  const pair = findRelayPairForChain(opts.db, opts.chainId);
  if (!pair) {
    return {
      ok: true,
      appliedTo: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  const config = relayPairConfigSchema.parse(JSON.parse(pair.config_json));

  if (!opts.sshExec) {
    throw new Error("SSH is not configured; exit sidecar routing cannot be deployed.");
  }

  let secrets = await decryptRelaySecrets(opts.masterKey, pair.secrets_ciphertext, pair.secrets_nonce);
  secrets = await ensureRelaySecretsForRender(config, secrets);

  const exitProfile = opts.db
    .query<{ host: string; ssh_port: number; ssh_user: string; ssh_password_ciphertext: Uint8Array; ssh_password_nonce: Uint8Array }, [number]>(
      `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(pair.exit_profile_id);
  if (!exitProfile) {
    throw new Error("Exit VPN profile not found");
  }

  const exitCred = await decryptSshCredential(
    opts.masterKey,
    exitProfile.ssh_password_ciphertext,
    exitProfile.ssh_password_nonce,
  );
  const exitEndpoint = await resolveProfileSshEndpoint(opts.db, pair.exit_profile_id, {
    host: exitProfile.host,
    port: exitProfile.ssh_port,
  });
  const exitTarget = buildProfileSshTarget(
    exitEndpoint,
    {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
      user: exitProfile.ssh_user,
      credential: exitCred,
    },
    { timeoutMs: 120_000 },
  );
  const exitConn = {
    host: exitTarget.host,
    port: exitTarget.port,
    user: exitTarget.user,
    credential: exitTarget.credential,
    timeoutMs: 120_000,
  };

  const pairIds = opts.db
    .query<{ entry_profile_id: number }, [number]>(
      "SELECT entry_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(pair.pair_id);
  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: pair.pair_id,
        entryProfileId: pairIds?.entry_profile_id ?? 0,
        exitProfileId: pair.exit_profile_id,
        config,
      })
    : undefined;

  const subsRows = listRelaySubscribers(opts.db, pair.pair_id);
  const sidecarSubs = subsRows.map((s) => ({ token: s.token, disabled: s.disabled === 1 }));
  const includeVision = shouldRenderVisionSidecar(config, secrets);
  const includeExitXray = shouldRenderExitXraySidecar(config, secrets);

  const entryLocalTermination = entryHopWantsEarlyTermination({
    entry: opts.entryRouting ?? null,
    exit: opts.exitRouting ?? null,
  });
  const rendered = renderExitSidecarAuthFiles({
    config,
    secrets,
    subscribers: sidecarSubs,
    ctx: renderCtx,
    entryRouting: opts.entryRouting,
    exitRouting: opts.exitRouting,
    entryLocalTermination,
  });

  const configPaths = sidecarConfigPaths(renderCtx, includeVision, includeExitXray);
  const uploadFiles = buildExitSidecarConfigUploadFiles(configPaths, rendered);

  if (uploadFiles.length === 0) {
    return {
      ok: true,
      appliedTo: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  const localDigestByPath = Object.fromEntries(
    uploadFiles.map((f) => [f.remotePath, sha256Hex(f.content)]),
  );
  const configRemotePaths = uploadFiles.map((f) => f.remotePath);
  const remoteConfigDigestByPath = await readRemoteSha256HexByPath(
    opts.sshExec,
    exitTarget,
    configRemotePaths,
  );
  const remoteAppliedStampByConfigPath = await readRemoteAppliedStampByConfigPath(
    opts.sshExec,
    exitTarget,
    configRemotePaths,
  );
  const { filesToUpload, reloadTargets, stampOnlyTargets } = planExitSidecarRoutingReload({
    uploadFiles,
    localDigestByPath,
    remoteConfigDigestByPath,
    remoteAppliedStampByConfigPath,
    renderCtx,
    includeVision,
    includeExitXray,
  });

  if (filesToUpload.length > 0) {
    await defaultSftpUpload(exitConn, filesToUpload, opts.sshExec, { parallelVerify: true });
  }

  const scriptReloadTargets = buildExitSidecarReloadTargetsFromRendered({
    rendered,
    renderCtx,
    includeExitXray,
    includeVision,
  });

  const reloadScriptPath = renderCtx
    ? sidecarReloadScriptPath(renderCtx)
    : "/usr/local/sbin/vpn-relay-reload-sidecars.sh";
  const reloadScriptContent = renderSidecarReloadScript({
    reloadTargets: scriptReloadTargets.length > 0 ? scriptReloadTargets : reloadTargets,
  });
  const syncReloadScriptOnly =
    filesToUpload.length === 0 &&
    reloadTargets.length === 0 &&
    scriptReloadTargets.length > 0 &&
    isIsolatedRelayPair(config);

  if (stampOnlyTargets.length > 0) {
    await defaultSftpUpload(
      exitConn,
      stampOnlyTargets.map((target) => ({
        remotePath: exitSidecarAppliedStampPath(target.configPath),
        content: `${target.configSha256}\n`,
        mode: 0o644,
      })),
      opts.sshExec,
    );
  }

  if (filesToUpload.length === 0 && reloadTargets.length === 0 && !syncReloadScriptOnly) {
    return {
      ok: true,
      appliedTo: "subscriptions_and_exit_sidecars",
      reloadedUnits: [],
      skippedUnits: [],
    };
  }

  await defaultSftpUpload(
    exitConn,
    [{ remotePath: reloadScriptPath, content: reloadScriptContent, mode: 0o755 }],
    opts.sshExec,
  );

  let reloadStdout = "";
  const shouldRunReload = reloadTargets.length > 0;
  if (shouldRunReload) {
    const reloadRemoteScript = wrapPhaseScriptWithErrTrap(
      exitSidecarRoutingReloadRemoteScript(reloadScriptPath),
    );

    const reload = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
      remoteScript: reloadRemoteScript,
      timeoutMs: 120_000,
    });
    if (reload.code !== 0) {
      throw new Error(
        `Exit sidecar reload failed (exit ${reload.code}): ${reload.stderr || reload.stdout}`.trim(),
      );
    }
    reloadStdout = reload.stdout ?? "";
    if (reloadTargets.length > 0) {
      await defaultSftpUpload(
        exitConn,
        reloadTargets.map((target) => ({
          remotePath: exitSidecarAppliedStampPath(target.configPath),
          content: `${target.configSha256}\n`,
          mode: 0o644,
        })),
        opts.sshExec,
      );
    }
  }

  const { restartedUnits: reloadedUnits, skippedUnits } = parseSidecarReloadScriptMarkers(reloadStdout);

  return {
    ok: true,
    appliedTo: "subscriptions_and_exit_sidecars",
    reloadedUnits,
    skippedUnits,
  };
}