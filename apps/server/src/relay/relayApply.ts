import type { Database } from "bun:sqlite";
import { PanelFencedError } from "../panel/ownerFence";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { decryptVpnPassword } from "../crypto/vpnSecret";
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
import { exitActiveStackDriftPaths, filterChangedFiles, relayBackupPathsForSide } from "./relayApplyPaths";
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
import type { RelayPairConfig } from "./types";
import { compensatePanelMutations, type PanelMutationLedgerEntry } from "../xui/panelClientCompensate";
import { ensureRelayPairPortsOnApply } from "./relayPairPortsPreApply";
import { buildRelayRenderContext } from "./relayRenderContext";

const e2eXrayConfigPath = "/usr/local/etc/xray/e2e-config.json";

const sftpUpload = buildSftpUploadFn();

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

async function runPhases(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  phases: { id: string; script: string }[],
  label: string,
): Promise<void> {
  for (const phase of phases) {
    const r = await execSshWithMgmtTunnelFallback(sshExec, target, {
      remoteScript: phase.script,
      timeoutMs: target.timeoutMs ?? 300_000,
    });
    if (r.code !== 0) throw new Error(`${label} ${phase.id}: ${r.stderr || r.stdout}`);
  }
}

export async function applyRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  subscriberApply?: { mutation?: RelaySubscriberMutation };
  force?: boolean;
}): Promise<{ backupStamp: string | null; noop?: boolean }> {
  const row = opts.db
    .query<
      {
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        entry_profile_id: number;
        exit_profile_id: number;
      },
      [number]
    >("SELECT * FROM relay_pairs WHERE id = ?")
    .get(opts.relayPairId);
  if (!row) throw new Error("relay pair not found");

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
  let secrets = effectiveCdnSecrets(
    opts.db,
    storedConfig,
    await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce),
  );
  const embeddedCdnActive =
    activeCdnFallback(storedConfig) != null &&
    (storedConfig.cdnEndpointId == null || storedConfig.cdnEndpointId <= 0);
  if (embeddedCdnActive) {
    const ensuredCdnSecrets = ensureCdnFallbackSecrets(secrets);
    secrets = ensuredCdnSecrets.secrets;
  }

  let persistedConfig = storedConfig;
  if (!storedConfig.adoption && usesXrayTieredBackbone(storedConfig)) {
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

  const config = relayPairConfigSchema.parse(withEffectiveCdnConfig(opts.db, persistedConfig));
  secrets = effectiveCdnSecrets(opts.db, config, secrets);

  const loadProfile = (id: number) =>
    opts.db
      .query<
        {
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
      )
      .get(id)!;

  const entryProfile = loadProfile(row.entry_profile_id);
  const exitProfile = loadProfile(row.exit_profile_id);
  const entryPass = await decryptVpnPassword(
    opts.masterKey,
    entryProfile.ssh_password_ciphertext,
    entryProfile.ssh_password_nonce,
  );
  const exitPass = await decryptVpnPassword(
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
      password: entryPass,
    },
    { timeoutMs: sshTimeoutMs },
  );
  const exitTarget = buildProfileSshTarget(
    exitEndpoint,
    {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
      user: exitProfile.ssh_user,
      password: exitPass,
    },
    { timeoutMs: sshTimeoutMs },
  );
  const entryConn = {
    host: entryTarget.host,
    port: entryTarget.port,
    user: entryTarget.user,
    password: entryTarget.password,
    timeoutMs: sshTimeoutMs,
  };
  const exitConn = {
    host: exitTarget.host,
    port: exitTarget.port,
    user: exitTarget.user,
    password: exitTarget.password,
    timeoutMs: sshTimeoutMs,
  };

  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const forceExitDeploy = process.env.RELAY_E2E_FORCE_EXIT_DEPLOY === "1";
  const skipExitSubsPipeline = config.adoption?.skipExitSubsPipeline === true;
  const subscriberApply = opts.subscriberApply;

  const desiredState = await buildRelayDesiredState({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config,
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
  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config,
      })
    : undefined;
  const pairIds = {
    pairId: opts.relayPairId,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
  };
  const entryBackupPaths = relayBackupPathsForSide("entry", config, secrets, renderCtx, pairIds);
  const exitBackupPaths = [
    ...new Set([
      ...relayBackupPathsForSide("exit", config, secrets, renderCtx, pairIds),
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
  for (const p of exitActiveDrift) exitChangedSet.add(p);
  if (opts.force) {
    if (exitDesired[`${RELAY_ETC_DIR}/rathole-client.${backboneActive}.toml`] !== undefined) {
      exitChangedSet.add(`${RELAY_ETC_DIR}/rathole-client.toml`);
    }
  }

  const fileDrift =
    entryChangedSet.size > 0 || exitChangedSet.size > 0;
  if (!fileDrift && !subscriberApply && !opts.force) {
    return { backupStamp: null, noop: true };
  }

  const cdnPrereqs = activeCdn
    ? {
        installXray: !activeCdn.skipXrayService,
        installNginx: !activeCdn.skipNginxOrigin,
        installNftables: activeCdn.quotaGuardEnabled,
      }
    : undefined;
  const xrayTieredBackbone = usesXrayTieredBackbone(config);
  const phaseOpts = {
    renderCtx,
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

  await runPhases(opts.sshExec, entryTarget, buildEntryPreflightPhases(phaseOpts), "entry preflight");
  await runPhases(opts.sshExec, exitTarget, buildExitPreflightPhases(phaseOpts), "exit preflight");
  if (!dockerE2e && activeCdn && !activeCdn.skipNginxOrigin) {
    const deliveryDomain = cdnDeliveryDomainResolved(activeCdn);
    if (deliveryDomain) {
      await runPhases(
        opts.sshExec,
        exitTarget,
        [
          {
            id: "cdn_origin_preflight",
            script: renderCdnOriginPreflightShell({
              deliveryDomain,
              nginxConfPath: `/etc/nginx/conf.d/${activeCdn.nginxConfName}`,
              serverLabel: exitProfile.host,
            }),
          },
        ],
        "cdn origin preflight",
      );
    }
  }

  if (entryChangedSet.size > 0) {
    await runPhases(
      opts.sshExec,
      entryTarget,
      buildEntryRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: entryBackupPaths,
        changedPaths: entryChangedSet,
        ...phaseOpts,
      }).filter((p) => p.id === "backup"),
      "entry",
    );
  }
  if (exitChangedSet.size > 0) {
    await runPhases(
      opts.sshExec,
      exitTarget,
      buildExitRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: exitBackupPaths,
        changedPaths: exitChangedSet,
        ...phaseOpts,
      }).filter((p) => p.id === "backup"),
      "exit",
    );
  }

  const writeCreatedManifest = async (target: ProfileSshTarget, created: string[]) => {
    if (created.length === 0) return;
    const quoted = created.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
    await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: `set -euo pipefail
base="/var/backups/vpn-manager-relay/${stamp.replace(/'/g, "'\\''")}"
mkdir -p "$base"
: > "$base/CREATED"
for f in ${quoted}; do echo "$f" >> "$base/CREATED"
done
`,
      timeoutMs: 60_000,
    });
  };

  const entryCreated = Object.keys(entryChanged).filter((p) => entryActual[p] === undefined);
  const exitCreated = Object.keys(exitChanged).filter((p) => exitActual[p] === undefined);
  await writeCreatedManifest(entryTarget, entryCreated);
  await writeCreatedManifest(exitTarget, exitCreated);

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
              script: buildRelayRollbackScript(stamp, "entry", config, secrets, {
                backupPaths: entryBackupPaths,
                createdPaths: entryCreated,
                dockerE2e,
                changedPaths: entryChangedSet,
                backboneActive,
                xrayTieredBackbone,
              }),
            },
          ],
          "entry rollback",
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
              script: buildRelayRollbackScript(stamp, "exit", config, secrets, {
                backupPaths: exitBackupPaths,
                createdPaths: exitCreated,
                dockerE2e,
                changedPaths: exitChangedSet,
                backboneActive,
                xrayTieredBackbone,
              }),
            },
          ],
          "exit rollback",
        );
      }
    } catch (rollbackErr) {
      const applyMsg = phaseErr instanceof Error ? phaseErr.message : String(phaseErr);
      const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      throw new Error(`apply failed: ${applyMsg}; rollback failed: ${rollbackMsg}`);
    }
    throw phaseErr;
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
    skipExitSubsPipeline &&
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

  if (entryChangedSet.size > 0) {
    await runPhases(
      opts.sshExec,
      entryTarget,
      buildEntryRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: entryBackupPaths,
        changedPaths: entryChangedSet,
        ...phaseOpts,
      }).filter((p) => p.id !== "backup"),
      "entry",
    );
  }
  if (exitChangedSet.size > 0) {
    const exitPhases = buildExitRelayApplyPhases({
      backupStamp: stamp,
      backupPaths: exitBackupPaths,
      changedPaths: exitChangedSet,
      deletedPaths: exitDeletedPaths,
      ...phaseOpts,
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
    );
  }

  const exitE2eXrayChanged = dockerE2e && exitChangedSet.has(e2eXrayConfigPath);
  if (exitChangedSet.size > 0 && (!skipExitSubsPipeline || subscriberApply || exitE2eXrayChanged)) {
    const reload = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
      remoteScript: `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
else
  if [ -x /usr/local/sbin/vpn-relay-reload-sidecars.sh ]; then
    /usr/local/sbin/vpn-relay-reload-sidecars.sh
  fi
  if [ -x /usr/local/bin/vpn-subs-build-exit ]; then
    /usr/local/bin/vpn-subs-build-exit
  fi
fi
`,
      timeoutMs: 120_000,
    });
    if (reload.code !== 0) {
      throw new Error(`exit subs reload: ${reload.stderr || reload.stdout}`);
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
  });
  assertRelayApplyHealthOrThrow(health, { xrayTieredBackbone });

  recordRelayBackupRows(opts.db, opts.relayPairId, stamp, {
    entry: entryChangedSet.size > 0,
    exit: exitChangedSet.size > 0,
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
      config,
      secrets,
      previousToken: rotateMutation.previousToken,
      rotateCredentialPairs,
    });
  }

  return { backupStamp: stamp };
  } catch (phaseErr) {
    await runRollback(phaseErr);
  }
}