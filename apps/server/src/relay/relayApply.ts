import type { Database } from "bun:sqlite";
import { PanelFencedError } from "../panel/ownerFence";
import { afterSubscriptionCacheMutation } from "../subscriptions/subscriptionCacheInvalidate";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
  type ProfileSshTarget,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import {
  buildEntryPreflightPhases,
  buildEntryRelayApplyPhases,
  buildExitPreflightPhases,
  buildExitRelayApplyPhases,
} from "./applyPhases";
import { decryptRelaySecrets, encryptRelaySecrets } from "./relaySecretsCrypto";
import { probeRelayPairHealth, recordRelayBackupRows } from "./relayHealth";
import { buildRelayDesiredState } from "./relayDesiredState";
import { getRelaySubscriberRowById } from "../db/relaySubscriberSecrets";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { provisionRelayExitPanel, syncRelayExitPanelSubscribers } from "./relayPanelProvision";
import type { RelaySubscriberMutation } from "./relaySubscriberDesired";
import {
  patchSubsUsersEntryEmails,
  rotateSubsUsersEntryCredentials,
} from "./relaySubsUsersLivePatch";
import { collectRotateCredentialPairs } from "./relaySubscriberRotateCredentials";
import { refreshRelaySubscriberArtifactsInDb } from "./relaySubscriberSync";
import type { CredentialReplacePair } from "./relaySubscriberCredentialSubstitute";
import { decryptXuiSecretsJson } from "../crypto/xuiSecrets";
import { buildPanelHttpsUrl } from "../net/panelAddress";
import { effectiveRelaySftpFileMode, fetchRemoteFileMeta } from "./relayRemoteFileMeta";
import { RELAY_ETC_DIR } from "./defaults";
import { HY2_PORT, clientEntryPort } from "./relayProfilePorts";
import {
  buildEntrySubsSyncPostExitShell,
  exitActiveStackDriftPaths,
  entryRestartUnitsForChangedPaths,
  exitRestartUnitsForChangedPaths,
  filterChangedFiles,
  relayBackupPathsForSide,
  renderBackboneFailoverGraceBumpShell,
  unitRestartShouldBumpBackboneFailoverGrace,
} from "./relayApplyPaths";
import { backboneStateDir } from "./relayRenderContext";
import {
  backboneUnitsForRuntimeReconciliation,
  exitChangedTouchesManagedSidecar,
  exitSidecarSystemdUnit,
  filterRestartUnitsByRemoteRuntimeStamp,
  managedExitSidecarSlots,
  planExitSidecarUnitReloadsFromRemote,
  readRemoteUnitRuntimeStamps,
  reconcileUnitRuntimeAfterSidecarReload,
  renderEnsureUnitFilesOnHostShell,
  renderRestoreUnitRuntimeStampShell,
  unitRuntimeStampPath,
  writeAdoptedUnitRuntimeStampsOnHost,
  type UnitRuntimeStampDecision,
} from "./relayUnitRuntimeApply";
import { buildRelayRenderContext, sidecarReloadScriptPath, subsSyncScriptPath } from "./relayRenderContext";
import { withRelayPairMutationLock } from "./relayPairMutationLock";
import { isRelayPairStopped } from "./relayPairStopGuards";
import { activeCdnFallback } from "./cdnFallback/schema";
import { effectiveCdnSecrets, withEffectiveCdnConfig } from "../cdnEndpoints/effective";
import { mergeCdnNginxIntoExitDesired } from "./cdnFallback/nginxMerge";
import { fetchRemoteGlobFiles } from "./relayRemote";
import { renderCdnOriginPreflightShell } from "./cdnFallback/originPreflight";
import { ensureCdnPortReservationsOnApply } from "./cdnFallback/persist";
import { ensureCdnFallbackSecrets } from "./cdnFallback/secrets";
import { cdnDeliveryDomainResolved } from "./cdnFallback/schema";
import { relayPairConfigSchema } from "./types";
import { assertRelayApplyHealthOrThrow } from "./healthProbe";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { WATCHDOG_TIER5_GRACE_SEC } from "./xrayTieredBackbone/constants";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { compensatePanelMutations, type PanelMutationLedgerEntry } from "../xui/panelClientCompensate";
import { withIsolatedAllocationForApply } from "./legacyConversion/conversionConfig";
import { conversionBlocksStandardApply } from "./legacyConversion/helpers";
import { isTieredIsolatedPair, isolatedSkipsPerPairSubsPipeline, pairStaysLegacyOnApply } from "./isolatedRelay";
import {
  parseIsolatedBackboneTlsStdout,
  renderIsolatedBackboneTlsProvisionScript,
  shouldPersistBackboneTlsState,
  shouldSkipIsolatedBackboneTlsProvision,
  validateBackboneTlsDomain,
} from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { backboneLayout } from "./relayBackboneLayout";
import { resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { applyPairExitSidecarReload } from "./relayPairExitSidecarApply";
import { ensureRelayPairPortsOnApply } from "./relayPairPortsPreApply";
import {
  ensureSni443ForPairApply,
  reconcileEntryHostSni443Front,
} from "./sni443/sni443Reconcile";
import { loadSni443IntoRenderContext } from "./sni443/resolveSni";
import {
  needsSidecarCertPin,
  parseSidecarCertPinStdout,
  renderSidecarCertPinScript,
} from "./sidecarCertPin";
import {
  finalizeRelayApplyErrorMessage,
  formatRelayApplyPhaseError,
  type RelayApplyErrorRedactionContext,
  wrapPhaseScriptWithErrTrap,
} from "./relayApplyErrors";

export type SftpUploadFn = ReturnType<typeof buildSftpUploadFn>;

const e2eXrayConfigPath = "/usr/local/etc/xray/e2e-config.json";

const defaultSftpUpload = buildSftpUploadFn();

const sftpFileMode = effectiveRelaySftpFileMode;

function toSftpFiles(
  map: Record<string, string>,
  meta: Record<string, { mode: number; owner: string }>,
): SftpUploadFile[] {
  return Object.entries(map).map(([remotePath, content]) => {
    const remote = meta[remotePath];
    return {
      remotePath,
      content,
      mode: sftpFileMode(remotePath, content, remote?.mode),
      owner: remote?.owner,
    };
  });
}

/** When both sides need deploy/restart, exit runs before entry so exit backbone is live before entry tier5-reverse recycles. */
export function pairApplyRelayHostPhaseOrder(
  exitPhaseWork: boolean,
  entryPhaseWork: boolean,
): Array<"exit" | "entry"> {
  const order: Array<"exit" | "entry"> = [];
  if (exitPhaseWork) order.push("exit");
  if (entryPhaseWork) order.push("entry");
  return order;
}

async function runPhases(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  phases: { id: string; title?: string; script: string }[],
  side: "entry" | "exit",
  profileLabel: string,
  redaction: RelayApplyErrorRedactionContext,
): Promise<void> {
  for (const phase of phases) {
    const remoteScript = wrapPhaseScriptWithErrTrap(phase.script);
    const r = await execSshWithMgmtTunnelFallback(sshExec, target, {
      remoteScript,
      timeoutMs: target.timeoutMs ?? 300_000,
    });
    if (r.code !== 0) {
      const message = formatRelayApplyPhaseError({
        side,
        profileLabel,
        phaseTitle: phase.title ?? phase.id,
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.code,
        redaction,
      });
      throw new Error(finalizeRelayApplyErrorMessage(message, redaction));
    }
  }
}

type BackboneTlsApplyTracker = {
  persisted: boolean;
  previousBackboneTls?: RelayPairConfig["backboneTls"];
  persistedConfig?: RelayPairConfig;
  configForRender?: RelayPairConfig;
  applyErrorRedaction?: () => RelayApplyErrorRedactionContext;
};

function restorePersistedBackboneTls(
  db: Database,
  relayPairId: number,
  tracker: BackboneTlsApplyTracker,
): void {
  if (!tracker.persisted || !tracker.persistedConfig) return;
  const current = tracker.configForRender?.backboneTls;
  if (current === tracker.previousBackboneTls) return;
  db.query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(
      JSON.stringify({ ...tracker.persistedConfig, backboneTls: tracker.previousBackboneTls }),
      relayPairId,
    );
}

export async function applyRelayPairCore(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  subscriberApply?: { mutation?: RelaySubscriberMutation };
  force?: boolean;
  allowStopped?: boolean;
  conversionParallelStage?: boolean;
  /** Subscription switch: re-apply isolated stack while DB remains staged (host-first handover). */
  conversionSubscriptionSwitch?: boolean;
  conversionSwitchRenderConfig?: RelayPairConfig;
  sftpUpload?: SftpUploadFn;
}): Promise<{
  backupStamp: string | null;
  noop?: boolean;
  sni443Degraded?: string;
  unitRuntime?: UnitRuntimeStampDecision[];
}> {
  const backboneTlsTracker: BackboneTlsApplyTracker = { persisted: false };
  try {
    return await applyRelayPairInner(opts, backboneTlsTracker);
  } catch (err) {
    try {
      restorePersistedBackboneTls(opts.db, opts.relayPairId, backboneTlsTracker);
    } catch {
      /* keep original apply error */
    }
    if (err instanceof PanelFencedError) throw err;
    const redaction = backboneTlsTracker.applyErrorRedaction?.();
    const raw = err instanceof Error ? err.message : String(err);
    const finalized = finalizeRelayApplyErrorMessage(raw, redaction);
    if (err instanceof Error) {
      err.message = finalized;
      throw err;
    }
    throw new Error(finalized);
  }
}

export async function applyRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  subscriberApply?: { mutation?: RelaySubscriberMutation };
  force?: boolean;
  sftpUpload?: SftpUploadFn;
}): Promise<{
  backupStamp: string | null;
  noop?: boolean;
  sni443Degraded?: string;
  unitRuntime?: UnitRuntimeStampDecision[];
}> {
  return withRelayPairMutationLock(opts.relayPairId, () => applyRelayPairCore(opts));
}

async function applyRelayPairInner(
  opts: {
    db: Database;
    masterKey: Uint8Array;
    relayPairId: number;
    sshExec: SshExecFn;
    subscriberApply?: { mutation?: RelaySubscriberMutation };
    force?: boolean;
    allowStopped?: boolean;
    conversionParallelStage?: boolean;
    conversionSubscriptionSwitch?: boolean;
    conversionSwitchRenderConfig?: RelayPairConfig;
    sftpUpload?: SftpUploadFn;
  },
  backboneTlsTracker: BackboneTlsApplyTracker,
): Promise<{ backupStamp: string | null; noop?: boolean; sni443Degraded?: string }> {
  const sftpUpload = opts.sftpUpload ?? defaultSftpUpload;
  const row = opts.db
    .query<
      {
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        entry_profile_id: number;
        exit_profile_id: number;
        last_apply_at: string | null;
      },
      [number]
    >(
      "SELECT config_json, secrets_ciphertext, secrets_nonce, entry_profile_id, exit_profile_id, last_apply_at FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("relay pair not found");

  if (!opts.allowStopped && isRelayPairStopped(opts.db, opts.relayPairId)) {
    throw new Error("chain_stopped");
  }

  if (!isPrimaryPanel(opts.db)) {
    throw new PanelFencedError({
      localEpoch: 0,
      remoteEpoch: 0,
      remoteInstanceId: "local",
      message: "Relay apply requires primary panel",
    });
  }
  for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
    await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
  }

  const storedConfig = relayPairConfigSchema.parse(JSON.parse(row.config_json) as RelayPairConfig);
  if (conversionBlocksStandardApply(storedConfig) && !opts.conversionParallelStage && !opts.conversionSubscriptionSwitch) {
    throw new Error(
      "relay pair has an in-progress legacy conversion; use POST /api/relay-pairs/:id/convert-to-isolated/stage instead of /apply",
    );
  }
  if (opts.conversionSubscriptionSwitch) {
    if (storedConfig.legacyConversion?.state !== "staged") {
      throw new Error("subscription switch host apply requires conversion state staged");
    }
    if (!storedConfig.legacyConversion?.reuseLegacyTier2Vhost) {
      throw new Error("subscription switch host apply requires reuseLegacyTier2Vhost");
    }
  }
  let secrets = effectiveCdnSecrets(
    opts.db,
    storedConfig,
    await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce),
  );
  const embeddedCdnActive =
    activeCdnFallback(storedConfig) != null &&
    (storedConfig.cdnEndpointId == null || storedConfig.cdnEndpointId <= 0);
  let embeddedCdnSecretsGenerated = false;
  if (embeddedCdnActive) {
    const ensuredCdnSecrets = ensureCdnFallbackSecrets(secrets);
    secrets = ensuredCdnSecrets.secrets;
    embeddedCdnSecretsGenerated = ensuredCdnSecrets.generated;
  }

  const subscriberTokens = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => s.token);
  const applyErrorRedaction = (): RelayApplyErrorRedactionContext => ({
    secrets,
    subscriberTokens,
  });
  backboneTlsTracker.applyErrorRedaction = applyErrorRedaction;

  let persistedConfig = storedConfig;
  if (
    !storedConfig.adoption &&
    usesXrayTieredBackbone(storedConfig) &&
    !pairStaysLegacyOnApply(storedConfig, row.last_apply_at)
  ) {
    const portsApply = await ensureRelayPairPortsOnApply({
      db: opts.db,
      masterKey: opts.masterKey,
      relayPairId: opts.relayPairId,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config: storedConfig,
      sshExec: opts.sshExec,
    });
    persistedConfig = portsApply.config;
    if (portsApply.entryReassignments.length > 0 || portsApply.exitReassignments.length > 0) {
      const lines = [
        ...portsApply.entryReassignments.map(
          (r) => `entry port ${r.purpose} ${r.oldPort}->${r.newPort} (${r.protocol})`,
        ),
        ...portsApply.exitReassignments.map(
          (r) => `exit port ${r.purpose} ${r.oldPort}->${r.newPort} (${r.protocol})`,
        ),
      ];
      console.info(`relay pair ${opts.relayPairId} port reconcile: ${lines.join("; ")}`);
    }
  }

  let config = withIsolatedAllocationForApply(
    relayPairConfigSchema.parse(withEffectiveCdnConfig(opts.db, persistedConfig)),
  );
  if (opts.conversionSubscriptionSwitch && opts.conversionSwitchRenderConfig) {
    config = relayPairConfigSchema.parse(opts.conversionSwitchRenderConfig);
  }
  secrets = effectiveCdnSecrets(opts.db, config, secrets);

  const loadProfile = (id: number) =>
    opts.db
      .query<
        {
          label: string;
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        "SELECT label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
      )
      .get(id)!;

  const entryProfile = loadProfile(row.entry_profile_id);
  const exitProfile = loadProfile(row.exit_profile_id);
  const entryProfileLabel = entryProfile.label?.trim() || entryProfile.host;
  const exitProfileLabel = exitProfile.label?.trim() || exitProfile.host;
  const entryCred = await decryptSshCredential(
    opts.masterKey,
    entryProfile.ssh_password_ciphertext,
    entryProfile.ssh_password_nonce,
  );
  const exitCred = await decryptSshCredential(
    opts.masterKey,
    exitProfile.ssh_password_ciphertext,
    exitProfile.ssh_password_nonce,
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const sshTimeoutMs = 300_000;
  const [entryEndpoint, exitEndpoint] = await Promise.all([
    resolveProfileSshEndpoint(opts.db, row.entry_profile_id, {
      host: entryProfile.host,
      port: entryProfile.ssh_port,
    }),
    resolveProfileSshEndpoint(opts.db, row.exit_profile_id, {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
    }),
  ]);
  const entryTarget = buildProfileSshTarget(
    entryEndpoint,
    {
      host: entryProfile.host,
      port: entryProfile.ssh_port,
      user: entryProfile.ssh_user,
      credential: entryCred,
    },
    { timeoutMs: sshTimeoutMs },
  );
  const exitTarget = buildProfileSshTarget(
    exitEndpoint,
    {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
      user: exitProfile.ssh_user,
      credential: exitCred,
    },
    { timeoutMs: sshTimeoutMs },
  );
  const entryConn = {
    host: entryTarget.host,
    port: entryTarget.port,
    user: entryTarget.user,
    credential: entryTarget.credential,
    timeoutMs: sshTimeoutMs,
  };
  const exitConn = {
    host: exitTarget.host,
    port: exitTarget.port,
    user: exitTarget.user,
    credential: exitTarget.credential,
    timeoutMs: sshTimeoutMs,
  };

  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const forceExitDeploy = process.env.RELAY_E2E_FORCE_EXIT_DEPLOY === "1";
  const skipExitSubsPipeline =
    config.adoption?.skipExitSubsPipeline === true || isolatedSkipsPerPairSubsPipeline(config);
  const subscriberApply = opts.subscriberApply;

  const previousBackboneTls = persistedConfig.backboneTls;
  backboneTlsTracker.previousBackboneTls = previousBackboneTls;
  backboneTlsTracker.persistedConfig = persistedConfig;
  const sni443Prep = await ensureSni443ForPairApply(opts.db, {
    pairId: opts.relayPairId,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
    masterKey: opts.masterKey,
    sshExec: opts.sshExec,
  });
  if (sni443Prep.config !== config) {
    opts.db
      .query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(sni443Prep.config), opts.relayPairId);
  }
  if (sni443Prep.warnings.length > 0) {
    console.info(
      `relay pair ${opts.relayPairId} sni443: ${sni443Prep.warnings.join("; ")}`,
    );
  }
  let configForRender = sni443Prep.config;
  let renderCtxEarly = configForRender.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config: configForRender,
      })
    : undefined;
  if (renderCtxEarly && configForRender.sni443?.enabled) {
    renderCtxEarly = loadSni443IntoRenderContext(
      opts.db,
      opts.relayPairId,
      configForRender,
      renderCtxEarly,
    );
  }
  if (
    renderCtxEarly &&
    isTieredIsolatedPair(config) &&
    !shouldSkipIsolatedBackboneTlsProvision({
      config,
      force: opts.force,
      subscriberApply: Boolean(subscriberApply),
      conversionParallelStage:
        opts.conversionParallelStage === true || opts.conversionSubscriptionSwitch === true,
    })
  ) {
    const tier2Plan = resolveTier2TlsPlan(config, renderCtxEarly);
    if (tier2Plan) {
      validateBackboneTlsDomain(tier2Plan.domain);
      const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
        opts.db,
        row.entry_profile_id,
        row.exit_profile_id,
        config,
      );
      const script = renderIsolatedBackboneTlsProvisionScript(tier2Plan, config, renderCtxEarly, {
        effectiveBackboneMode,
      });
      const tlsRes = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
        remoteScript: script,
        timeoutMs: sshTimeoutMs,
      });
      if (tlsRes.code !== 0) {
        const message = formatRelayApplyPhaseError({
          side: "exit",
          profileLabel: exitProfileLabel,
          phaseTitle: "Provision backbone TLS",
          stdout: tlsRes.stdout,
          stderr: tlsRes.stderr,
          exitCode: tlsRes.code,
          redaction: applyErrorRedaction(),
        });
        throw new Error(finalizeRelayApplyErrorMessage(message, applyErrorRedaction()));
      }
      const parsed = parseIsolatedBackboneTlsStdout(tlsRes.stdout);
      if (parsed.unexpected) {
        throw new Error(
          finalizeRelayApplyErrorMessage(
            `Exit server ${exitProfileLabel}: Provision backbone TLS failed. unexpected script output`,
            applyErrorRedaction(),
          ),
        );
      }
      const nextBackboneTls = {
        domain: tier2Plan.domain,
        available: parsed.available,
        checkedAt: new Date().toISOString(),
      };
      if (shouldPersistBackboneTlsState(previousBackboneTls, nextBackboneTls)) {
        opts.db
          .query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(JSON.stringify({ ...persistedConfig, backboneTls: nextBackboneTls }), opts.relayPairId);
        backboneTlsTracker.persisted = true;
      }
      configForRender = { ...config, backboneTls: nextBackboneTls };
    }
  }

  backboneTlsTracker.configForRender = configForRender;

  if (renderCtxEarly && needsSidecarCertPin(configForRender) && !dockerE2e) {
    try {
      const pinScript = renderSidecarCertPinScript(configForRender, renderCtxEarly, secrets);
      const pinRes = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
        remoteScript: pinScript,
        timeoutMs: sshTimeoutMs,
      });
      const parsedHash = parseSidecarCertPinStdout(pinRes.stdout);
      const storedRow = opts.db
        .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
        .get(opts.relayPairId);
      const storedConfigJson = storedRow
        ? (relayPairConfigSchema.parse(JSON.parse(storedRow.config_json)) as RelayPairConfig)
        : persistedConfig;
      if (pinRes.code === 0 && parsedHash && parsedHash !== storedConfigJson.sidecarCertSha256) {
        const nextPersisted = { ...storedConfigJson, sidecarCertSha256: parsedHash };
        opts.db
          .query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(JSON.stringify(nextPersisted), opts.relayPairId);
        backboneTlsTracker.persistedConfig = backboneTlsTracker.persistedConfig
          ? { ...backboneTlsTracker.persistedConfig, sidecarCertSha256: parsedHash }
          : nextPersisted;
        persistedConfig = nextPersisted;
        configForRender = { ...configForRender, sidecarCertSha256: parsedHash };
        backboneTlsTracker.configForRender = configForRender;
      } else if (pinRes.code !== 0 || !parsedHash) {
        console.warn(
          `relay pair ${opts.relayPairId}: sidecar cert pin probe failed or missing hash (exit ${exitProfileLabel})`,
        );
      }
    } catch (err) {
      console.warn(
        `relay pair ${opts.relayPairId}: sidecar cert pin probe error (exit ${exitProfileLabel}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  const desiredState = await buildRelayDesiredState({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config: configForRender,
    secrets,
    sshExec: opts.sshExec,
    entryConn,
    exitConn,
    entryTarget,
    exitTarget,
    subscriberApply,
  });
  secrets = desiredState.secrets;
  const entryDesired = desiredState.entryDesired;
  const exitDesired = desiredState.exitDesired;
  const entryActual = desiredState.entryActual;
  const exitActual = desiredState.exitActual;
  const activeCfForPorts = activeCdnFallback(config);
  if (activeCfForPorts?.scopedHostFiles === true) {
    ensureCdnPortReservationsOnApply(opts.db, row.exit_profile_id, opts.relayPairId, activeCfForPorts);
  }
  const activeCdn = activeCdnFallback(config);
  if (
    opts.sshExec &&
    !dockerE2e &&
    config.cdnEndpointId == null &&
    activeCdn &&
    !activeCdn.skipNginxOrigin
  ) {
    const onHostCdnConfs = await fetchRemoteGlobFiles(
      opts.sshExec,
      exitConn,
      "/etc/nginx/conf.d/vpn-manager-cdn*.conf",
      120_000,
      { sshTarget: exitTarget },
    );
    for (const [path, content] of Object.entries(onHostCdnConfs)) {
      exitActual[path] = content;
    }
  }
  const cdnNginxMerge = await mergeCdnNginxIntoExitDesired(
    opts.db,
    opts.masterKey,
    row.exit_profile_id,
    opts.relayPairId,
    config,
    secrets,
    exitDesired,
    exitActual,
  );
  const cdnNginxTouched = cdnNginxMerge.touchedPaths;
  const cdnNginxRemoved = cdnNginxMerge.removedPaths;
  const backboneActive = desiredState.backboneActive;
  let renderCtx = configForRender.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config: configForRender,
      })
    : undefined;
  if (renderCtx && configForRender.sni443?.enabled) {
    renderCtx = loadSni443IntoRenderContext(
      opts.db,
      opts.relayPairId,
      configForRender,
      renderCtx,
    );
  }
  const pairIds = {
    pairId: opts.relayPairId,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
  };
  const entryBackupPaths = relayBackupPathsForSide(
    "entry",
    configForRender,
    secrets,
    renderCtx,
    pairIds,
  );
  const exitBackupPaths = [
    ...new Set([
      ...relayBackupPathsForSide("exit", configForRender, secrets, renderCtx, pairIds),
      ...cdnNginxTouched,
      ...cdnNginxRemoved,
    ]),
  ].sort();

  const entryChanged = filterChangedFiles(entryDesired, entryActual);
  const exitChanged = filterChangedFiles(exitDesired, exitActual);
  const entryChangedSet = new Set(Object.keys(entryChanged));
  const exitChangedSet = new Set(Object.keys(exitChanged));
  for (const p of cdnNginxRemoved) {
    if (exitActual[p] !== undefined) exitChangedSet.add(p);
  }
  const exitDeletedPaths = new Set(cdnNginxRemoved);

  const exitActiveDrift = exitActiveStackDriftPaths(exitDesired, exitActual, backboneActive);
  // Docker e2e activates rathole-client.toml via e2e-relay-activate; drift here only
  // pollutes exitChangedSet without an upload and blocks isolated-pair noop applies.
  if (!dockerE2e) {
    for (const p of exitActiveDrift) exitChangedSet.add(p);
  }
  let tier2NginxOrphanOnExit = false;
  if (renderCtx && isTieredIsolatedPair(configForRender) && !dockerE2e) {
    const layout = backboneLayout(renderCtx);
    if (
      exitActual[layout.tier2NginxConfPath] !== undefined &&
      exitDesired[layout.tier2NginxConfPath] === undefined
    ) {
      exitChangedSet.add(layout.tier2NginxConfPath);
      tier2NginxOrphanOnExit = true;
    }
  }
  if (opts.force) {
    if (exitDesired[`${RELAY_ETC_DIR}/rathole-client.${backboneActive}.toml`] !== undefined) {
      exitChangedSet.add(`${RELAY_ETC_DIR}/rathole-client.toml`);
    }
  }
  if (renderCtx) {
    const reloadScriptPath = sidecarReloadScriptPath(renderCtx);
    delete exitChanged[reloadScriptPath];
    exitChangedSet.delete(reloadScriptPath);
  }

  const exitStackOrchestrationDrift =
    !dockerE2e && (exitActiveDrift.length > 0 || tier2NginxOrphanOnExit);
  const cdnNginxRemovalDrift = cdnNginxRemoved.some((p) => exitActual[p] !== undefined);
  const fileDrift =
    Object.keys(entryChanged).length > 0 ||
    Object.keys(exitChanged).length > 0 ||
    cdnNginxRemovalDrift ||
    exitStackOrchestrationDrift;
  const xrayTieredBackbonePre = usesXrayTieredBackbone(configForRender);
  const runtimePathKeys = [...new Set([...Object.keys(entryDesired), ...Object.keys(exitDesired)])];
  let exitSidecarReconcile = false;
  let backboneReconcile = false;
  let unitRuntimeDecisions: UnitRuntimeStampDecision[] = [];
  if (renderCtx) {
    if (dockerE2e) {
      const entryUnitsToEnsure = Object.fromEntries(
        Object.entries(entryDesired).filter(
          ([p, content]) =>
            p.startsWith("/etc/systemd/system/") &&
            p.endsWith(".service") &&
            entryActual[p] !== content,
        ),
      );
      const entryUnitShell = renderEnsureUnitFilesOnHostShell(entryUnitsToEnsure);
      if (entryUnitShell) {
        await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
          remoteScript: entryUnitShell,
          timeoutMs: 120_000,
        });
      }
      const exitUnitsToEnsure = Object.fromEntries(
        Object.entries(exitDesired).filter(
          ([p, content]) =>
            p.startsWith("/etc/systemd/system/") &&
            p.endsWith(".service") &&
            exitActual[p] !== content,
        ),
      );
      const exitUnitShell = renderEnsureUnitFilesOnHostShell(exitUnitsToEnsure);
      if (exitUnitShell) {
        await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
          remoteScript: exitUnitShell,
          timeoutMs: 120_000,
        });
      }
    }
    const sidecarPlan = await planExitSidecarUnitReloadsFromRemote({
      sshExec: opts.sshExec,
      exitTarget,
      renderCtx,
      config: configForRender,
      secrets,
      pathKeys: runtimePathKeys,
      changedPaths: exitChangedSet,
    });
    if (sidecarPlan.adopt.length > 0) {
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, exitTarget, sidecarPlan.adopt);
    }
    exitSidecarReconcile = sidecarPlan.restart.length > 0;
    for (const t of sidecarPlan.restart) {
      unitRuntimeDecisions.push({
        unit: t.unit,
        action: "restart",
        fingerprint: t.fingerprint,
        stampPath: t.stampPath,
        reason: fileDrift ? "sidecar-stamp" : "sidecar-restart",
      });
    }
    for (const t of sidecarPlan.adopt) {
      unitRuntimeDecisions.push({
        unit: t.unit,
        action: "adopt",
        fingerprint: t.fingerprint,
        stampPath: t.stampPath,
        reason: "bootstrap",
      });
    }
    let backboneRestartSides = 0;
    for (const side of ["entry", "exit"] as const) {
      const units = backboneUnitsForRuntimeReconciliation(
        side,
        renderCtx,
        configForRender,
        xrayTieredBackbonePre,
      );
      if (units.length === 0) continue;
      const changedPaths = fileDrift
        ? side === "entry"
          ? entryChangedSet
          : exitChangedSet
        : new Set<string>();
      const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
        sshExec: opts.sshExec,
        target: side === "entry" ? entryTarget : exitTarget,
        side,
        renderCtx,
        config: configForRender,
        secrets,
        units,
        pathKeys: runtimePathKeys,
        changedPaths,
        force: opts.force,
      });
      if (filtered.adopted.length > 0) {
        await writeAdoptedUnitRuntimeStampsOnHost(
          opts.sshExec,
          side === "entry" ? entryTarget : exitTarget,
          filtered.adopted,
        );
      }
      unitRuntimeDecisions.push(...filtered.decisions);
      if (filtered.units.length > 0) backboneRestartSides += 1;
    }
    backboneReconcile = backboneRestartSides > 0;
  } else if (dockerE2e && (fileDrift || subscriberApply)) {
    const sidecarPlan = await planExitSidecarUnitReloadsFromRemote({
      sshExec: opts.sshExec,
      exitTarget,
      renderCtx: undefined,
      config: configForRender,
      secrets,
      pathKeys: runtimePathKeys,
      changedPaths: exitChangedSet,
    });
    if (sidecarPlan.adopt.length > 0) {
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, exitTarget, sidecarPlan.adopt);
    }
    exitSidecarReconcile = sidecarPlan.restart.length > 0;
    for (const t of sidecarPlan.restart) {
      unitRuntimeDecisions.push({
        unit: t.unit,
        action: "restart",
        fingerprint: t.fingerprint,
        stampPath: t.stampPath,
        reason: fileDrift ? "sidecar-stamp" : "sidecar-restart",
      });
    }
    for (const t of sidecarPlan.adopt) {
      unitRuntimeDecisions.push({
        unit: t.unit,
        action: "adopt",
        fingerprint: t.fingerprint,
        stampPath: t.stampPath,
        reason: "bootstrap",
      });
    }
  }
  const blockNoopForExitSidecarStamp = renderCtx ? exitSidecarReconcile : false;
  const sidecarOnlyReconcile =
    Boolean(renderCtx) &&
    !fileDrift &&
    !subscriberApply &&
    !opts.force &&
    exitSidecarReconcile &&
    !backboneReconcile;
  if (!fileDrift && !subscriberApply && !opts.force && !blockNoopForExitSidecarStamp && !backboneReconcile) {
    if (embeddedCdnSecretsGenerated) {
      const encEarly = await encryptRelaySecrets(opts.masterKey, secrets);
      opts.db
        .query(
          `UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
        )
        .run(encEarly.ciphertext, encEarly.nonce, opts.relayPairId);
    }
    return { backupStamp: null, noop: true, unitRuntime: unitRuntimeDecisions };
  }

  const cdnPrereqs = activeCdn
    ? {
        installXray: !activeCdn.skipXrayService,
        installNginx: !activeCdn.skipNginxOrigin,
        installNftables: activeCdn.quotaGuardEnabled,
      }
    : undefined;
  const xrayTieredBackbone = xrayTieredBackbonePre;
  const conversionStageStyle =
    opts.conversionParallelStage === true || opts.conversionSubscriptionSwitch === true;
  const phaseOpts = {
    config: configForRender,
    secrets,
    renderCtx,
    conversionParallelStage: conversionStageStyle,
    skipSidecarInstall: config.adoption?.skipSidecarInstallScript === true,
    skipExitSubsPipeline,
    dockerE2e,
    backboneActive,
    xrayTieredBackbone,
    cdnPrereqs:
      xrayTieredBackbone && !cdnPrereqs
        ? { installXray: true }
        : cdnPrereqs
          ? { ...cdnPrereqs, installXray: cdnPrereqs.installXray ?? xrayTieredBackbone }
          : undefined,
    healthProbe: {
      entryIpv4: config.entryAddresses.ipv4,
      entryIpv6: config.entryAddresses.ipv6,
      controlPort: config.backbone?.ratholeControlPort ?? 24680,
    },
  };

  await runPhases(
    opts.sshExec,
    entryTarget,
    buildEntryPreflightPhases(phaseOpts),
    "entry",
    entryProfileLabel,
    applyErrorRedaction(),
  );
  await runPhases(
    opts.sshExec,
    exitTarget,
    buildExitPreflightPhases(phaseOpts),
    "exit",
    exitProfileLabel,
    applyErrorRedaction(),
  );
  if (!dockerE2e && activeCdn && !activeCdn.skipNginxOrigin) {
    const deliveryDomain = cdnDeliveryDomainResolved(activeCdn);
    if (deliveryDomain) {
      await runPhases(
        opts.sshExec,
        exitTarget,
        [
          {
            id: "cdn_origin_preflight",
            title: "CDN origin preflight",
            script: renderCdnOriginPreflightShell({
              deliveryDomain,
              nginxConfPath: `/etc/nginx/conf.d/${activeCdn.nginxConfName}`,
              serverLabel: exitProfile.host,
            }),
          },
        ],
        "exit",
        exitProfileLabel,
        applyErrorRedaction(),
      );
    }
  }

  if (Object.keys(entryChanged).length > 0) {
    await runPhases(
      opts.sshExec,
      entryTarget,
      buildEntryRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: entryBackupPaths,
        changedPaths: entryChangedSet,
        ...phaseOpts,
        desiredPaths: new Set(Object.keys(entryDesired)),
      }).filter((p) => p.id === "backup"),
      "entry",
      entryProfileLabel,
      applyErrorRedaction(),
    );
  }
  if (Object.keys(exitChanged).length > 0) {
    await runPhases(
      opts.sshExec,
      exitTarget,
      buildExitRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: exitBackupPaths,
        changedPaths: exitChangedSet,
        ...phaseOpts,
        desiredPaths: new Set(Object.keys(exitDesired)),
      }).filter((p) => p.id === "backup"),
      "exit",
      exitProfileLabel,
      applyErrorRedaction(),
    );
  }

  const writeCreatedManifest = async (
    target: ProfileSshTarget,
    side: "entry" | "exit",
    created: string[],
  ) => {
    if (created.length === 0) return;
    const quoted = created.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
    const r = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: `set -euo pipefail
base="/var/backups/vpn-manager-relay/${stamp.replace(/'/g, "'\\''")}"
mkdir -p "$base"
: > "$base/CREATED"
for f in ${quoted}; do echo "$f" >> "$base/CREATED"
done
`,
      timeoutMs: 60_000,
    });
    if (r.code !== 0) {
      const label = side === "entry" ? entryProfileLabel : exitProfileLabel;
      const message = formatRelayApplyPhaseError({
        side,
        profileLabel: label,
        phaseTitle: "Write created-files manifest",
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.code,
        redaction: applyErrorRedaction(),
      });
      throw new Error(finalizeRelayApplyErrorMessage(message, applyErrorRedaction()));
    }
  };

  const entryCreated = Object.keys(entryChanged).filter((p) => entryActual[p] === undefined);
  const exitCreated = Object.keys(exitChanged).filter((p) => exitActual[p] === undefined);
  await writeCreatedManifest(entryTarget, "entry", entryCreated);
  await writeCreatedManifest(exitTarget, "exit", exitCreated);

  let panelLedger: PanelMutationLedgerEntry[] = [];
  let panelSession: { panelApiBase: string; cookieHeader: string } | null = null;
  let rotateCredentialPairs: CredentialReplacePair[] | undefined;

  const runRollback = async (phaseErr: unknown): Promise<never> => {
    const { buildRelayRollbackScript } = await import("./relayRollback");
    if (panelSession && panelLedger.length > 0) {
      await compensatePanelMutations({
        panelApiBase: panelSession.panelApiBase,
        cookieHeader: panelSession.cookieHeader,
        ledger: panelLedger,
      });
    }
    try {
      if (entryChangedSet.size > 0) {
        await runPhases(
          opts.sshExec,
          entryTarget,
          [
            {
              id: "rollback",
              title: "Rollback entry",
              script: buildRelayRollbackScript(stamp, "entry", configForRender, secrets, {
                backupPaths: entryBackupPaths,
                createdPaths: entryCreated,
                dockerE2e,
                changedPaths: entryChangedSet,
                backboneActive,
                xrayTieredBackbone,
                renderCtx,
                conversionParallelStage: conversionStageStyle,
              }),
            },
          ],
          "entry",
          entryProfileLabel,
          applyErrorRedaction(),
        );
      }
      if (exitChangedSet.size > 0) {
        await runPhases(
          opts.sshExec,
          exitTarget,
          [
            {
              id: "rollback",
              title: "Rollback exit",
              script: buildRelayRollbackScript(stamp, "exit", configForRender, secrets, {
                backupPaths: exitBackupPaths,
                createdPaths: exitCreated,
                dockerE2e,
                changedPaths: exitChangedSet,
                backboneActive,
                xrayTieredBackbone,
                renderCtx,
                conversionParallelStage: conversionStageStyle,
              }),
            },
          ],
          "exit",
          exitProfileLabel,
          applyErrorRedaction(),
        );
      }
    } catch (rollbackErr) {
      if (phaseErr instanceof PanelFencedError) throw phaseErr;
      const applyMsg = phaseErr instanceof Error ? phaseErr.message : String(phaseErr);
      const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      const redaction = applyErrorRedaction();
      throw new Error(
        finalizeRelayApplyErrorMessage(
          `apply failed: ${applyMsg}; rollback failed: ${rollbackMsg}`,
          redaction,
        ),
      );
    }
    if (phaseErr instanceof PanelFencedError) throw phaseErr;
    const redaction = applyErrorRedaction();
    throw new Error(
      finalizeRelayApplyErrorMessage(
        phaseErr instanceof Error ? phaseErr.message : String(phaseErr),
        redaction,
      ),
    );
  };

  try {
  const exitPanelRow = opts.db
    .query<
      {
        panel_hostname: string;
        xui_web_base_path: string | null;
        xui_panel_port: number | null;
        xui_secrets_ciphertext: Uint8Array | null;
        xui_secrets_nonce: Uint8Array | null;
        operational_status: string;
      },
      [number]
    >(
      `SELECT panel_hostname, xui_web_base_path, xui_panel_port, xui_secrets_ciphertext, xui_secrets_nonce, operational_status
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(row.exit_profile_id);

  if (
    subscriberApply?.mutation &&
    config.adoption?.skipExitSubsPipeline === true &&
    exitPanelRow &&
    exitPanelRow.operational_status === "working" &&
    exitPanelRow.xui_secrets_ciphertext &&
    exitPanelRow.xui_secrets_nonce
  ) {
    const xui = await decryptXuiSecretsJson(
      opts.masterKey,
      exitPanelRow.xui_secrets_ciphertext,
      exitPanelRow.xui_secrets_nonce,
    );
    const panelUrl = buildPanelHttpsUrl(
      exitPanelRow.panel_hostname,
      exitPanelRow.xui_web_base_path,
      exitPanelRow.xui_panel_port,
    );
    if (panelUrl && xui.v === 1) {
      const subs = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const m = subscriberApply.mutation;
      const targetRow = (() => {
        if (m.kind === "remove") {
          return { token: m.token, displayName: m.displayName, disabled: false };
        }
        const subRow = getRelaySubscriberRowById(opts.db, m.subId);
        if (!subRow || subRow.relay_pair_id !== opts.relayPairId) return null;
        return { token: subRow.token, displayName: subRow.display_name, disabled: subRow.disabled === 1 };
      })();
      if (!targetRow) {
        throw new Error("subscriber apply: target row missing after DB mutation");
      }
      const { loginCookie } = await import("../xui/panelLoginCookie");
      const { base, cookieHeader } = await loginCookie({
        panelBaseUrl: panelUrl,
        adminUsername: xui.adminUsername,
        adminPassword: xui.adminPassword,
      });
      panelSession = { panelApiBase: base, cookieHeader };
      const secretsBeforePanelSync = secrets;
      const panelResult = await syncRelayExitPanelSubscribers({
        panelBaseUrl: panelUrl,
        adminUsername: xui.adminUsername,
        adminPassword: xui.adminPassword,
        config,
        secrets,
        subscribers: subs,
        target: targetRow,
        mutation: m,
        ledger: panelLedger,
      });
      secrets = panelResult.secrets;
      if (m.kind === "rotate") {
        const preRotatePanelClientIds = [
          ...new Set(panelResult.preRotatePanelClientIds ?? []),
        ];
        rotateCredentialPairs = collectRotateCredentialPairs({
          previousToken: m.previousToken,
          newToken: targetRow.token,
          displayName: targetRow.displayName,
          secrets: secretsBeforePanelSync,
          config,
          onHostFiles: { ...exitActual, ...entryActual },
          preRotatePanelClientIds,
        });
        const subsPath = "/root/vpn-subs/subs-users.json";
        const subsContent = exitChanged[subsPath] ?? exitDesired[subsPath];
        if (subsContent) {
          const patched = rotateSubsUsersEntryCredentials(
            subsContent,
            m.previousToken,
            targetRow.token,
            [],
            rotateCredentialPairs,
          );
          if (patched && patched !== subsContent) {
            exitChanged[subsPath] = patched;
            exitChangedSet.add(subsPath);
          }
        }
      }
      if (m.kind === "add") {
        const subsPath = "/root/vpn-subs/subs-users.json";
        const subsContent = exitChanged[subsPath] ?? exitDesired[subsPath];
        const panelEmails =
          secrets.subscriberPanelEmailsByToken?.[targetRow.token.toLowerCase()] ??
          secrets.subscriberPanelEmailsByToken?.[targetRow.token];
        if (subsContent && panelEmails?.length) {
          const patched = patchSubsUsersEntryEmails(subsContent, targetRow.token, panelEmails);
          if (patched && patched !== subsContent) {
            exitChanged[subsPath] = patched;
            exitChangedSet.add(subsPath);
          }
        }
      }
      if (
        entryChangedSet.size === 0 &&
        exitChangedSet.size === 0 &&
        !panelResult.changed
      ) {
        if (embeddedCdnSecretsGenerated) {
          const encEarly = await encryptRelaySecrets(opts.masterKey, secrets);
          opts.db
            .query(
              `UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
            )
            .run(encEarly.ciphertext, encEarly.nonce, opts.relayPairId);
        }
        return { backupStamp: null, noop: true };
      }
    }
  }

  const entryUploadKeys = Object.keys(entryChanged);
  const exitUploadKeys = Object.keys(exitChanged);
  const entryMeta =
    entryUploadKeys.length > 0
      ? await fetchRemoteFileMeta(opts.sshExec, entryConn, entryUploadKeys)
      : {};
  const exitMeta =
    exitUploadKeys.length > 0
      ? await fetchRemoteFileMeta(opts.sshExec, exitConn, exitUploadKeys)
      : {};

  if (entryUploadKeys.length > 0) {
    await sftpUpload(entryConn, toSftpFiles(entryChanged, entryMeta), opts.sshExec);
  }
  if (exitUploadKeys.length > 0) {
    await sftpUpload(exitConn, toSftpFiles(exitChanged, exitMeta), opts.sshExec);
  }

  const allPathKeys = [...new Set([...Object.keys(entryDesired), ...Object.keys(exitDesired)])];
  let runtimeStampByUnit: Record<string, { stampPath: string; fingerprint: string }> = {};
  let entryRestartUnitsOverride: string[] | undefined;
  let exitRestartUnitsOverride: string[] | undefined;
  if (!sidecarOnlyReconcile && entryChangedSet.size > 0) {
    const entryCandidates = entryRestartUnitsForChangedPaths(entryChangedSet, renderCtx);
    if (entryCandidates.length > 0) {
      const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
        sshExec: opts.sshExec,
        target: entryTarget,
        side: "entry",
        renderCtx,
        config: configForRender,
        secrets,
        units: entryCandidates,
        pathKeys: allPathKeys,
        changedPaths: entryChangedSet,
        force: opts.force,
      });
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, entryTarget, filtered.adopted);
      unitRuntimeDecisions.push(...filtered.decisions);
      entryRestartUnitsOverride = filtered.units;
      runtimeStampByUnit = { ...runtimeStampByUnit, ...filtered.runtimeStampByUnit };
    }
  }
  if (!sidecarOnlyReconcile && exitChangedSet.size > 0) {
    const exitCandidates = exitRestartUnitsForChangedPaths(exitChangedSet, {
      backboneActive,
      xrayTieredBackbone: phaseOpts.xrayTieredBackbone,
      renderCtx,
      config: configForRender,
      secrets,
    });
    if (exitCandidates.length > 0) {
      const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
        sshExec: opts.sshExec,
        target: exitTarget,
        side: "exit",
        renderCtx,
        config: configForRender,
        secrets,
        units: exitCandidates,
        pathKeys: allPathKeys,
        changedPaths: exitChangedSet,
        force: opts.force,
      });
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, exitTarget, filtered.adopted);
      unitRuntimeDecisions.push(...filtered.decisions);
      exitRestartUnitsOverride = filtered.units;
      runtimeStampByUnit = { ...runtimeStampByUnit, ...filtered.runtimeStampByUnit };
    }
  }
  if (!sidecarOnlyReconcile && backboneReconcile && renderCtx) {
    const entryBackboneUnits = backboneUnitsForRuntimeReconciliation(
      "entry",
      renderCtx,
      configForRender,
      xrayTieredBackbone,
    );
    if (entryBackboneUnits.length > 0) {
      const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
        sshExec: opts.sshExec,
        target: entryTarget,
        side: "entry",
        renderCtx,
        config: configForRender,
        secrets,
        units: entryBackboneUnits,
        pathKeys: allPathKeys,
        changedPaths: new Set(),
        force: opts.force,
      });
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, entryTarget, filtered.adopted);
      unitRuntimeDecisions.push(...filtered.decisions);
      entryRestartUnitsOverride = filtered.units;
      runtimeStampByUnit = { ...runtimeStampByUnit, ...filtered.runtimeStampByUnit };
    }
    const exitBackboneUnits = backboneUnitsForRuntimeReconciliation(
      "exit",
      renderCtx,
      configForRender,
      xrayTieredBackbone,
    );
    if (exitBackboneUnits.length > 0) {
      const filtered = await filterRestartUnitsByRemoteRuntimeStamp({
        sshExec: opts.sshExec,
        target: exitTarget,
        side: "exit",
        renderCtx,
        config: configForRender,
        secrets,
        units: exitBackboneUnits,
        pathKeys: allPathKeys,
        changedPaths: new Set(),
        force: opts.force,
      });
      await writeAdoptedUnitRuntimeStampsOnHost(opts.sshExec, exitTarget, filtered.adopted);
      unitRuntimeDecisions.push(...filtered.decisions);
      exitRestartUnitsOverride = filtered.units;
      runtimeStampByUnit = { ...runtimeStampByUnit, ...filtered.runtimeStampByUnit };
    }
  }

  const entryPhaseWork =
    Object.keys(entryChanged).length > 0 ||
    (entryRestartUnitsOverride != null && entryRestartUnitsOverride.length > 0);
  const exitPhaseWork =
    Object.keys(exitChanged).length > 0 ||
    exitStackOrchestrationDrift ||
    (exitRestartUnitsOverride != null && exitRestartUnitsOverride.length > 0);

  let sni443Degraded: string | undefined;
  const frontRow = opts.db
    .query<{ enabled: number }, [number]>(
      "SELECT enabled FROM host_sni443_front WHERE vpn_profile_id = ?",
    )
    .get(row.entry_profile_id);
  const needsSni443Reconcile =
    Boolean(opts.sshExec) &&
    (configForRender.sni443?.enabled === true || frontRow?.enabled === 1);

  const hostPhaseOrder = pairApplyRelayHostPhaseOrder(
    !sidecarOnlyReconcile && exitPhaseWork,
    !sidecarOnlyReconcile && entryPhaseWork,
  );
  const tier5GracePreExitSec = Math.max(WATCHDOG_TIER5_GRACE_SEC, 45);
  for (const hostSide of hostPhaseOrder) {
    if (hostSide === "exit" && exitPhaseWork) {
      if (xrayTieredBackbone && renderCtx) {
        const graceScript = renderBackboneFailoverGraceBumpShell(
          backboneStateDir(renderCtx),
          tier5GracePreExitSec,
        );
        const graceBump = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
          remoteScript: graceScript,
          timeoutMs: 30_000,
        });
        if (graceBump.code !== 0) {
          const msg = (graceBump.stderr || graceBump.stdout || "tier5 grace bump failed").trim();
          console.warn(`relay apply: entry tier5 failover grace pre-exit bump failed: ${msg}`);
        }
      }
      const exitPhases = buildExitRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: exitBackupPaths,
        changedPaths: exitChangedSet,
        deletedPaths: exitDeletedPaths,
        ...phaseOpts,
        desiredPaths: new Set(Object.keys(exitDesired)),
        exitRestartUnits: exitRestartUnitsOverride,
        runtimeStampByUnit,
      }).filter((p) => p.id !== "backup");
      if (dockerE2e) {
        await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
          remoteScript: "pkill -x rathole 2>/dev/null || true",
          timeoutMs: 30_000,
        });
      }
      await runPhases(
        opts.sshExec,
        exitTarget,
        exitPhases.filter((p) => !(dockerE2e && !forceExitDeploy && p.id === "deploy_configs")),
        "exit",
        exitProfileLabel,
        applyErrorRedaction(),
      );
      if (
        xrayTieredBackbone &&
        renderCtx &&
        exitRestartUnitsOverride?.some(unitRestartShouldBumpBackboneFailoverGrace)
      ) {
        const graceScript = renderBackboneFailoverGraceBumpShell(
          backboneStateDir(renderCtx),
          WATCHDOG_TIER5_GRACE_SEC,
        );
        const graceRefresh = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
          remoteScript: graceScript,
          timeoutMs: 30_000,
        });
        if (graceRefresh.code !== 0) {
          const msg = (graceRefresh.stderr || graceRefresh.stdout || "tier5 grace refresh failed").trim();
          console.warn(`relay apply: entry tier5 failover grace post-exit refresh failed: ${msg}`);
        }
      }
    }
    if (hostSide === "entry" && entryPhaseWork) {
      if (needsSni443Reconcile) {
        const sniFront = await reconcileEntryHostSni443Front({
          db: opts.db,
          masterKey: opts.masterKey,
          entryProfileId: row.entry_profile_id,
          sshExec: opts.sshExec!,
          stamp,
          forceActiveInFrontPairIds: [opts.relayPairId],
        });
        if (!sniFront.ok) {
          sni443Degraded = sniFront.error;
        }
      }
      await runPhases(
        opts.sshExec,
        entryTarget,
        buildEntryRelayApplyPhases({
          backupStamp: stamp,
          backupPaths: entryBackupPaths,
          changedPaths: entryChangedSet,
          ...phaseOpts,
          desiredPaths: new Set(Object.keys(entryDesired)),
          entryRestartUnits: entryRestartUnitsOverride,
          runtimeStampByUnit,
        }).filter((p) => p.id !== "backup"),
        "entry",
        entryProfileLabel,
        applyErrorRedaction(),
      );
    }
  }

  if (needsSni443Reconcile && sni443Degraded === undefined && !entryPhaseWork) {
    const sniFront = await reconcileEntryHostSni443Front({
      db: opts.db,
      masterKey: opts.masterKey,
      entryProfileId: row.entry_profile_id,
      sshExec: opts.sshExec!,
      stamp,
      forceActiveInFrontPairIds: [opts.relayPairId],
    });
    if (!sniFront.ok) {
      sni443Degraded = sniFront.error;
    }
  }

  if (
    renderCtx &&
    !isolatedSkipsPerPairSubsPipeline(config) &&
    !dockerE2e &&
    exitChangedSet.size > 0 &&
    entryChangedSet.size > 0
  ) {
    const subsSyncScript = subsSyncScriptPath(renderCtx);
    const subsTouched = [...entryChangedSet].some(
      (p) =>
        p === subsSyncScript ||
        p.includes(renderCtx.entry.subscriptionsDir) ||
        p.includes("vpn-subs") ||
        p === `/etc/systemd/system/${renderCtx.entry.systemd.entrySubsSyncTimer}` ||
        p === `/etc/systemd/system/${renderCtx.entry.systemd.entrySubsSync}`,
    );
    if (subsTouched) {
      await runPhases(
        opts.sshExec,
        entryTarget,
        [
          {
            id: "subs_sync_initial",
            title: "Initial subscription sync after exit is up",
            script: `set -euo pipefail
${buildEntrySubsSyncPostExitShell(renderCtx)}`,
          },
        ],
        "entry",
        entryProfileLabel,
        applyErrorRedaction(),
      );
    }
  }

  const exitE2eXrayChanged = dockerE2e && exitChangedSet.has(e2eXrayConfigPath);
  const exitSidecarMaterialChange = exitChangedTouchesManagedSidecar(
    exitChangedSet,
    renderCtx,
    configForRender,
    secrets,
  );
  const runExitSidecarReload = renderCtx
    ? exitChangedSet.size > 0 ||
      exitSidecarReconcile ||
      opts.force ||
      subscriberApply ||
      exitE2eXrayChanged
    : dockerE2e
      ? exitSidecarMaterialChange ||
        exitSidecarReconcile ||
        opts.force ||
        subscriberApply
      : exitChangedSet.size > 0 || Boolean(subscriberApply) || opts.force;
  if (
    runExitSidecarReload &&
    (!skipExitSubsPipeline || subscriberApply || exitE2eXrayChanged || renderCtx || dockerE2e)
  ) {
  let restoreExitSidecarStampsShell = "";
  if (sidecarOnlyReconcile && renderCtx) {
    const stampPaths = managedExitSidecarSlots(configForRender, secrets).map((slot) =>
      unitRuntimeStampPath(renderCtx, exitSidecarSystemdUnit(renderCtx, slot)),
    );
    if (stampPaths.length > 0) {
      const priorStamps = await readRemoteUnitRuntimeStamps(opts.sshExec, exitTarget, stampPaths);
      restoreExitSidecarStampsShell = renderRestoreUnitRuntimeStampShell(priorStamps);
    }
  }
  try {
    if (renderCtx || dockerE2e) {
      const chainRouting = loadChainRoutingForRelayPair(opts.db, opts.relayPairId);
      const subsRows = listRelaySubscribers(opts.db, opts.relayPairId);
      const sidecarSubs = subsRows.map((s) => ({ token: s.token, disabled: s.disabled === 1 }));
      const sidecarReloadResult = await applyPairExitSidecarReload({
        db: opts.db,
        config: configForRender,
        secrets,
        renderCtx,
        exitTarget,
        exitConn,
        sshExec: opts.sshExec,
        sidecarSubs,
        entryRouting: chainRouting.entry,
        exitRouting: chainRouting.exit,
        runSubsBuild: !isolatedSkipsPerPairSubsPipeline(config) && !skipExitSubsPipeline,
        dockerE2e,
        sftpUpload,
        material: exitDesired,
        changedPaths: exitChangedSet,
        subscriberApply: Boolean(subscriberApply),
      });
      unitRuntimeDecisions = reconcileUnitRuntimeAfterSidecarReload(
        unitRuntimeDecisions,
        sidecarReloadResult.reloadedUnits,
      );
    } else {
      const reloadScript = "/usr/local/sbin/vpn-relay-reload-sidecars.sh";
      const buildExitSubs = isolatedSkipsPerPairSubsPipeline(config) ? "" : `
  if [ -x /usr/local/bin/vpn-subs-build-exit ]; then
    /usr/local/bin/vpn-subs-build-exit
  fi`;
      const reloadRemoteScript = wrapPhaseScriptWithErrTrap(`set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
else
  if [ -x ${reloadScript} ]; then
    ${reloadScript}
  fi${buildExitSubs}
fi
`);
      const reload = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
        remoteScript: reloadRemoteScript,
        timeoutMs: 120_000,
      });
      if (reload.code !== 0) {
        throw new Error(
          formatRelayApplyPhaseError({
            side: "exit",
            profileLabel: exitProfileLabel,
            phaseTitle: "Reload exit sidecars and subscription bundle",
            stdout: reload.stdout,
            stderr: reload.stderr,
            exitCode: reload.code,
            redaction: applyErrorRedaction(),
          }),
        );
      }
    }
  } catch (reloadErr) {
    if (restoreExitSidecarStampsShell.trim()) {
      await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
        remoteScript: wrapPhaseScriptWithErrTrap(`set -euo pipefail
${restoreExitSidecarStampsShell}`),
        timeoutMs: 120_000,
      });
    }
    const raw = reloadErr instanceof Error ? reloadErr.message : String(reloadErr);
    const message =
      raw.includes("Exit sidecar reload failed") || raw.includes("profileLabel")
        ? raw
        : formatRelayApplyPhaseError({
            side: "exit",
            profileLabel: exitProfileLabel,
            phaseTitle: "Reload exit sidecars and subscription bundle",
            stdout: "",
            stderr: raw,
            exitCode: 1,
            redaction: applyErrorRedaction(),
          });
    throw new Error(finalizeRelayApplyErrorMessage(message, applyErrorRedaction()));
  }
    if (subscriberApply && dockerE2e) {
      const exitHy2ListenPort = configForRender.allocatedPorts?.exit?.hy2?.port ?? 443;
      const entryHy2RatholePort = clientEntryPort(configForRender, "hy2", HY2_PORT);
      const entryRefresh = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
        remoteScript: wrapPhaseScriptWithErrTrap(`set -euo pipefail
if [ ! -f /docker/e2e-mode ]; then exit 0; fi
/docker/e2e-relay-activate.sh entry
for _ in $(seq 1 45); do
  pgrep -x rathole >/dev/null && ss -tlnp 2>/dev/null | grep -qE ':24680\\s' && break
  sleep 1
done
pgrep -x rathole >/dev/null
ss -tlnp 2>/dev/null | grep -qE ':24680\\s'
`),
        timeoutMs: 120_000,
      });
      if (entryRefresh.code !== 0) {
        throw new Error(
          formatRelayApplyPhaseError({
            side: "entry",
            profileLabel: entryProfileLabel,
            phaseTitle: "Refresh entry relay after subscriber sidecar reload",
            stdout: entryRefresh.stdout,
            stderr: entryRefresh.stderr,
            exitCode: entryRefresh.code,
            redaction: applyErrorRedaction(),
          }),
        );
      }
      const exitRefresh = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
        remoteScript: wrapPhaseScriptWithErrTrap(`set -euo pipefail
if [ ! -f /docker/e2e-mode ]; then exit 0; fi
/docker/e2e-relay-activate.sh exit
for _ in $(seq 1 45); do
  pgrep -x rathole >/dev/null && ss -ulnp 2>/dev/null | grep -qE ':${exitHy2ListenPort}([[:space:]]|$)' && break
  sleep 1
done
pgrep -x rathole >/dev/null
ss -ulnp 2>/dev/null | grep -qE ':${exitHy2ListenPort}([[:space:]]|$)'
`),
        timeoutMs: 120_000,
      });
      if (exitRefresh.code === 0) {
        const entryTunnel = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
          remoteScript: wrapPhaseScriptWithErrTrap(`set -euo pipefail
if [ ! -f /docker/e2e-mode ]; then exit 0; fi
for _ in $(seq 1 45); do
  ss -ulnp 2>/dev/null | grep -qE ':${entryHy2RatholePort}([[:space:]]|$)' && exit 0
  sleep 1
done
ss -ulnp 2>/dev/null | grep -qE ':${entryHy2RatholePort}([[:space:]]|$)'
`),
          timeoutMs: 120_000,
        });
        if (entryTunnel.code !== 0) {
          throw new Error(
            formatRelayApplyPhaseError({
              side: "entry",
              profileLabel: entryProfileLabel,
              phaseTitle: "Wait for entry hy2 UDP tunnel after subscriber sidecar reload",
              stdout: entryTunnel.stdout,
              stderr: entryTunnel.stderr,
              exitCode: entryTunnel.code,
              redaction: applyErrorRedaction(),
            }),
          );
        }
      }
      if (exitRefresh.code !== 0) {
        throw new Error(
          formatRelayApplyPhaseError({
            side: "exit",
            profileLabel: exitProfileLabel,
            phaseTitle: "Refresh exit relay after subscriber sidecar reload",
            stdout: exitRefresh.stdout,
            stderr: exitRefresh.stderr,
            exitCode: exitRefresh.code,
            redaction: applyErrorRedaction(),
          }),
        );
      }
    }
  }

  if (
    subscriberApply &&
    !skipExitSubsPipeline &&
    exitPanelRow &&
    exitPanelRow.operational_status === "working" &&
    exitPanelRow.xui_secrets_ciphertext &&
    exitPanelRow.xui_secrets_nonce
  ) {
    const xui = await decryptXuiSecretsJson(
      opts.masterKey,
      exitPanelRow.xui_secrets_ciphertext,
      exitPanelRow.xui_secrets_nonce,
    );
    const panelUrl = buildPanelHttpsUrl(
      exitPanelRow.panel_hostname,
      exitPanelRow.xui_web_base_path,
      exitPanelRow.xui_panel_port,
    );
    if (panelUrl && xui.v === 1) {
      const subs = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const panel = await provisionRelayExitPanel({
        panelBaseUrl: panelUrl,
        adminUsername: xui.adminUsername,
        adminPassword: xui.adminPassword,
        config,
        secrets,
        subscribers: subs,
        renderCtx: renderCtx ?? undefined,
        db: opts.db,
        pairId: opts.relayPairId,
      });
      secrets = panel.secrets;
    }
  } else if (
    !subscriberApply &&
    !skipExitSubsPipeline &&
    !dockerE2e &&
    exitPanelRow &&
    exitPanelRow.operational_status === "working" &&
    exitPanelRow.xui_secrets_ciphertext &&
    exitPanelRow.xui_secrets_nonce &&
    exitChangedSet.size > 0
  ) {
    const xui = await decryptXuiSecretsJson(
      opts.masterKey,
      exitPanelRow.xui_secrets_ciphertext,
      exitPanelRow.xui_secrets_nonce,
    );
    const panelUrl = buildPanelHttpsUrl(
      exitPanelRow.panel_hostname,
      exitPanelRow.xui_web_base_path,
      exitPanelRow.xui_panel_port,
    );
    if (panelUrl && xui.v === 1) {
      const subs = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const panel = await provisionRelayExitPanel({
        panelBaseUrl: panelUrl,
        adminUsername: xui.adminUsername,
        adminPassword: xui.adminPassword,
        config,
        secrets,
        subscribers: subs,
        renderCtx: renderCtx ?? undefined,
        db: opts.db,
        pairId: opts.relayPairId,
      });
      secrets = panel.secrets;
    }
  }

  const enc = await encryptRelaySecrets(opts.masterKey, secrets);
  opts.db
    .query(
      `UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
    )
    .run(enc.ciphertext, enc.nonce, opts.relayPairId);

  const health = await probeRelayPairHealth({
    db: opts.db,
    masterKey: opts.masterKey,
    relayPairId: opts.relayPairId,
    sshExec: opts.sshExec,
    allowStopped: opts.allowStopped,
  });
  assertRelayApplyHealthOrThrow(health, {
    xrayTieredBackbone,
    entryLabel: entryProfileLabel,
    exitLabel: exitProfileLabel,
    redaction: applyErrorRedaction(),
  });

  const onlyBenignUnitRuntime =
    unitRuntimeDecisions.length === 0 ||
    unitRuntimeDecisions.every((d) => d.action === "unchanged" || d.action === "adopt");
  const hadMaterialFileWork =
    Object.keys(entryChanged).length > 0 ||
    Object.keys(exitChanged).length > 0 ||
    cdnNginxRemovalDrift ||
    exitStackOrchestrationDrift;
  if (
    !subscriberApply &&
    !opts.force &&
    onlyBenignUnitRuntime &&
    !hadMaterialFileWork
  ) {
    return { backupStamp: null, noop: true, unitRuntime: unitRuntimeDecisions, sni443Degraded };
  }
  recordRelayBackupRows(opts.db, opts.relayPairId, stamp, {
    entry: Object.keys(entryChanged).length > 0,
    exit: Object.keys(exitChanged).length > 0,
  });

  const rotateMutation = subscriberApply?.mutation;
  if (
    rotateMutation?.kind === "rotate" &&
    rotateCredentialPairs &&
    rotateCredentialPairs.length > 0
  ) {
    refreshRelaySubscriberArtifactsInDb({
      db: opts.db,
      relayPairId: opts.relayPairId,
      subId: rotateMutation.subId,
      config: configForRender,
      secrets,
      previousToken: rotateMutation.previousToken,
      rotateCredentialPairs,
    });
  }

  void afterSubscriptionCacheMutation(opts.db, opts.masterKey);

  return { backupStamp: stamp, sni443Degraded, unitRuntime: unitRuntimeDecisions };
  } catch (phaseErr) {
    await runRollback(phaseErr);
  }
}