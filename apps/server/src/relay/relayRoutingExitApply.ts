import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn } from "../vpn/sshSftp";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { findRelayPairForChain } from "../users/userProvisioning";
import type { HopRoutingProfile } from "./chainRoutingCompile";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import { isRelayPairStopped } from "./relayPairStopGuards";
import { buildRelayRenderContext, sidecarReloadScriptPath } from "./relayRenderContext";
import { listRelaySubscribers } from "./relaySubscriberDb";
import {
  exitSidecarConfigPath,
  renderExitSidecarAuthFiles,
  renderSidecarReloadScript,
  shouldRenderExitXraySidecar,
  shouldRenderVisionSidecar,
} from "./relaySidecarAuth";
import { effectiveRelaySftpFileMode } from "./relayRemoteFileMeta";
import { relayPairConfigSchema } from "./types";
import { wrapPhaseScriptWithErrTrap } from "./relayApplyErrors";
import { isIsolatedRelayPair } from "./isolatedRelay";

const defaultSftpUpload = buildSftpUploadFn();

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

function sidecarConfigPaths(
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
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

function reloadedUnitNames(
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  includeVision: boolean,
  includeExitXray: boolean,
): string[] {
  const systemd = renderCtx?.exit.systemd;
  const units = [
    systemd?.sidecarHy2 ?? "test-hy2.service",
    systemd?.sidecarHy2b ?? "test-hy2-b.service",
    systemd?.sidecarTuic ?? "test-tuic.service",
  ];
  if (includeVision) {
    units.push(systemd?.sidecarVision ?? "test-vless-vision.service");
  }
  if (includeExitXray) {
    units.push(systemd?.sidecarXrayExit ?? "test-xray-exit.service");
  }
  return units;
}

export type RoutingExitApplyResult =
  | { ok: true; appliedTo: "subscriptions_only"; message: string }
  | { ok: true; appliedTo: "subscriptions_and_exit_sidecars"; reloadedUnits: string[] };

export async function applyRoutingProfileToExitSidecars(opts: {
  db: Database;
  masterKey: Uint8Array;
  chainId: number;
  entryRouting: HopRoutingProfile | null;
  exitRouting: HopRoutingProfile | null;
  sshExec?: SshExecFn;
}): Promise<RoutingExitApplyResult> {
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
  const adoptedLegacy =
    Boolean(config.adoption) && !isIsolatedRelayPair(config) && !config.allocatedPorts;
  if (adoptedLegacy || pair.apply_status !== "applied" || isRelayPairStopped(opts.db, pair.pair_id)) {
    return {
      ok: true,
      appliedTo: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
  }

  if (!opts.sshExec) {
    throw new Error("SSH is not configured; exit sidecar routing cannot be deployed.");
  }

  if (!pair.secrets_ciphertext || !pair.secrets_nonce) {
    return {
      ok: true,
      appliedTo: "subscriptions_only",
      message:
        "Subscription rules are active immediately; no managed relay exit sidecars to reload.",
    };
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

  const rendered = renderExitSidecarAuthFiles({
    config,
    secrets,
    subscribers: sidecarSubs,
    ctx: renderCtx,
    entryRouting: opts.entryRouting,
    exitRouting: opts.exitRouting,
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

  await defaultSftpUpload(exitConn, uploadFiles, opts.sshExec);

  const reloadScriptPath = renderCtx
    ? sidecarReloadScriptPath(renderCtx)
    : "/usr/local/sbin/vpn-relay-reload-sidecars.sh";
  const reloadScriptContent = renderSidecarReloadScript({
    includeVision,
    includeExitXray,
    ctx: renderCtx,
  });
  await defaultSftpUpload(
    exitConn,
    [{ remotePath: reloadScriptPath, content: reloadScriptContent, mode: 0o755 }],
    opts.sshExec,
  );

  const reloadRemoteScript = wrapPhaseScriptWithErrTrap(`set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
else
  if [ -x ${reloadScriptPath} ]; then
    ${reloadScriptPath}
  fi
fi
`);

  const reload = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
    remoteScript: reloadRemoteScript,
    timeoutMs: 120_000,
  });
  if (reload.code !== 0) {
    throw new Error(
      `Exit sidecar reload failed (exit ${reload.code}): ${reload.stderr || reload.stdout}`.trim(),
    );
  }

  return {
    ok: true,
    appliedTo: "subscriptions_and_exit_sidecars",
    reloadedUnits: reloadedUnitNames(renderCtx, includeVision, includeExitXray),
  };
}