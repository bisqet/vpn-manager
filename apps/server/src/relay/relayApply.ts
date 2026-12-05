import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import {
  buildEntryPreflightPhases,
  buildEntryRelayApplyPhases,
  buildExitPreflightPhases,
  buildExitRelayApplyPhases,
} from "./applyPhases";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { decryptRelaySecrets, encryptRelaySecrets } from "./relaySecretsCrypto";
import { recordRelayBackupRows } from "./relayHealth";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";
import { provisionRelayExitPanel } from "./relayPanelProvision";
import { decryptXuiSecretsJson } from "../crypto/xuiSecrets";
import { buildPanelHttpsUrl } from "../net/panelAddress";
import { fetchRemoteFiles } from "./relayRemote";
import { defaultRelaySecretFileMode, fetchRemoteFileMeta } from "./relayRemoteFileMeta";
import {
  filterChangedFiles,
  relayBackupPathsForSide,
  renderedRelayRemotePaths,
} from "./relayApplyPaths";
import type { RelayPairConfig } from "./types";

const sftpUpload = buildSftpUploadFn();

function sftpFileMode(remotePath: string, content: string, existingMode?: number): number {
  if (existingMode != null) return existingMode;
  if (remotePath.endsWith(".sh") || remotePath.endsWith(".py")) return 0o755;
  if (
    (remotePath.startsWith("/usr/local/bin/") || remotePath.startsWith("/usr/local/sbin/")) &&
    content.startsWith("#!")
  ) {
    return 0o755;
  }
  return defaultRelaySecretFileMode(remotePath);
}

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
  conn: { host: string; port: number; user: string; password: string },
  phases: { id: string; script: string }[],
  label: string,
): Promise<void> {
  for (const phase of phases) {
    const r = await sshExec({ ...conn, remoteScript: phase.script, timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`${label} ${phase.id}: ${r.stderr || r.stdout}`);
  }
}

export async function applyRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<{ backupStamp: string; noop?: boolean }> {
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

  const config = JSON.parse(row.config_json) as RelayPairConfig;
  let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);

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
  const entryConn = {
    host: entryProfile.host,
    port: entryProfile.ssh_port,
    user: entryProfile.ssh_user,
    password: entryPass,
    timeoutMs: sshTimeoutMs,
  };
  const exitConn = {
    host: exitProfile.host,
    port: exitProfile.ssh_port,
    user: exitProfile.ssh_user,
    password: exitPass,
    timeoutMs: sshTimeoutMs,
  };

  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const forceExitDeploy = process.env.RELAY_E2E_FORCE_EXIT_DEPLOY === "1";
  const pathLists = renderedRelayRemotePaths(config, secrets);
  const entryBackupPaths = relayBackupPathsForSide("entry", config, secrets);
  const exitBackupPaths = relayBackupPathsForSide("exit", config, secrets);

  const e2eXrayPath = "/usr/local/etc/xray/e2e-config.json";
  const skipExitSubsPipeline = config.adoption?.skipExitSubsPipeline === true;

  const subsRows = listRelaySubscribers(opts.db, opts.relayPairId);
  const subsUserPaths = subsRows.flatMap((r) =>
    r.disabled === 1
      ? []
      : [`/root/vpn-subs/users/${r.token}/amneziawg.conf`, `/root/vpn-subs/users/${r.token}/xray.json`],
  );
  const exitPrefetchPaths = [...new Set([...pathLists.exit, e2eXrayPath, ...subsUserPaths])];
  const entryActual = await fetchRemoteFiles(opts.sshExec, entryConn, pathLists.entry);
  const exitActual = await fetchRemoteFiles(opts.sshExec, exitConn, exitPrefetchPaths);

  let e2eXrayJson: string | undefined;
  if (dockerE2e) {
    const onHost = exitActual[e2eXrayPath];
    if (onHost !== undefined && onHost.length > 0) {
      e2eXrayJson = onHost;
    } else if (!skipExitSubsPipeline) {
      const subs = subsRows.map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const local = await provisionRelayExitLocalPanel({ config, secrets, subscribers: subs });
      secrets = local.secrets;
      e2eXrayJson = local.xrayJson;
    }
  }

  const entryDesired = renderEntryRelayFiles(config, secrets).files;
  let exitDesired = { ...renderExitRelayFiles(config, secrets).files };
  if (e2eXrayJson) {
    exitDesired[e2eXrayPath] = e2eXrayJson;
  }
  if (skipExitSubsPipeline) {
    for (const p of Object.keys(exitDesired)) {
      if (p.startsWith("/root/vpn-subs/")) delete exitDesired[p];
    }
  }

  let exitDeployFiles: Record<string, string> = {};
  if (!skipExitSubsPipeline) {
    const exitDeploy = await buildExitDeploySftpFiles({
      db: opts.db,
      relayPairId: opts.relayPairId,
      config,
      secrets,
      onHostFiles: exitActual,
    });
    secrets = exitDeploy.secrets;
    exitDeployFiles = exitDeploy.files;
    exitDesired = { ...exitDesired, ...exitDeployFiles };
    const missingOnHost = Object.keys(exitDeployFiles).filter((p) => exitActual[p] === undefined);
    if (missingOnHost.length > 0) {
      Object.assign(
        exitActual,
        await fetchRemoteFiles(opts.sshExec, exitConn, missingOnHost),
      );
    }
  }

  const exitFetchPaths = [...new Set([...exitPrefetchPaths, ...Object.keys(exitDeployFiles)])];

  const entryChanged = filterChangedFiles(entryDesired, entryActual);
  const exitChanged = filterChangedFiles(exitDesired, exitActual);
  const entryChangedSet = new Set(Object.keys(entryChanged));
  const exitChangedSet = new Set(Object.keys(exitChanged));

  if (entryChangedSet.size === 0 && exitChangedSet.size === 0) {
    return { backupStamp: stamp, noop: true };
  }

  if (process.env.RELAY_E2E_LOG_APPLY_DRIFT === "1") {
    console.error(
      JSON.stringify({
        relayApplyDrift: {
          entry: [...entryChangedSet].sort(),
          exit: [...exitChangedSet].sort(),
        },
      }),
    );
  }

  const phaseOpts = {
    skipSidecarInstall: config.adoption?.skipSidecarInstallScript === true,
    skipExitSubsPipeline,
    dockerE2e,
  };

  await runPhases(opts.sshExec, entryConn, buildEntryPreflightPhases(phaseOpts), "entry preflight");
  await runPhases(opts.sshExec, exitConn, buildExitPreflightPhases(phaseOpts), "exit preflight");

  if (entryChangedSet.size > 0) {
    await runPhases(
      opts.sshExec,
      entryConn,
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
      exitConn,
      buildExitRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: exitBackupPaths,
        changedPaths: exitChangedSet,
        ...phaseOpts,
      }).filter((p) => p.id === "backup"),
      "exit",
    );
  }

  const entryMeta =
    entryChangedSet.size > 0
      ? await fetchRemoteFileMeta(opts.sshExec, entryConn, Object.keys(entryChanged))
      : {};
  const exitMeta =
    exitChangedSet.size > 0
      ? await fetchRemoteFileMeta(opts.sshExec, exitConn, Object.keys(exitChanged))
      : {};

  if (entryChangedSet.size > 0) {
    await sftpUpload(entryConn, toSftpFiles(entryChanged, entryMeta), opts.sshExec);
  }
  if (exitChangedSet.size > 0) {
    await sftpUpload(exitConn, toSftpFiles(exitChanged, exitMeta), opts.sshExec);
  }

  const writeCreatedManifest = async (
    side: "entry" | "exit",
    conn: typeof entryConn,
    created: string[],
  ) => {
    if (created.length === 0) return;
    const quoted = created.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
    await opts.sshExec({
      ...conn,
      remoteScript: `set -euo pipefail
base="/var/backups/vpn-manager-relay/${stamp.replace(/'/g, "'\\''")}"
mkdir -p "$base"
for f in ${quoted}; do echo "$f" >> "$base/CREATED"
done
`,
      timeoutMs: 60_000,
    });
  };

  const entryCreated = [...entryChangedSet].filter((p) => entryActual[p] === undefined);
  const exitCreated = [...exitChangedSet].filter((p) => exitActual[p] === undefined);
  await writeCreatedManifest("entry", entryConn, entryCreated);
  await writeCreatedManifest("exit", exitConn, exitCreated);

  try {
  if (entryChangedSet.size > 0) {
    await runPhases(
      opts.sshExec,
      entryConn,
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
      ...phaseOpts,
    }).filter((p) => p.id !== "backup");
    if (dockerE2e) {
      await opts.sshExec({
        ...exitConn,
        remoteScript: "pkill -x rathole 2>/dev/null || true",
        timeoutMs: 30_000,
      });
    }
    await runPhases(
      opts.sshExec,
      exitConn,
      exitPhases.filter((p) => !(dockerE2e && !forceExitDeploy && p.id === "deploy_configs")),
      "exit",
    );
  }
  } catch (phaseErr) {
    const { buildRelayRollbackScript } = await import("./relayRollback");
    if (entryChangedSet.size > 0) {
      await runPhases(
        opts.sshExec,
        entryConn,
        [
          {
            id: "rollback",
            title: "Rollback entry",
            script: buildRelayRollbackScript(stamp, "entry", config, secrets, {
              createdPaths: entryCreated,
              dockerE2e,
            }),
          },
        ],
        "entry rollback",
      );
    }
    if (exitChangedSet.size > 0) {
      await runPhases(
        opts.sshExec,
        exitConn,
        [
          {
            id: "rollback",
            title: "Rollback exit",
            script: buildRelayRollbackScript(stamp, "exit", config, secrets, {
              createdPaths: exitCreated,
              dockerE2e,
            }),
          },
        ],
        "exit rollback",
      );
    }
    throw phaseErr;
  }

  const exitPanel = opts.db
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
    !dockerE2e &&
    exitPanel &&
    exitPanel.operational_status === "working" &&
    exitPanel.xui_secrets_ciphertext &&
    exitPanel.xui_secrets_nonce
  ) {
    const xui = await decryptXuiSecretsJson(
      opts.masterKey,
      exitPanel.xui_secrets_ciphertext,
      exitPanel.xui_secrets_nonce,
    );
    const panelUrl = buildPanelHttpsUrl(
      exitPanel.panel_hostname,
      exitPanel.xui_web_base_path,
      exitPanel.xui_panel_port,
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

  if (exitChangedSet.size > 0 && !config.adoption?.skipExitSubsPipeline) {
    const reload = await opts.sshExec({
      ...exitConn,
      remoteScript: `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
else
  chmod +x /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
  /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
  /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
fi
`,
      timeoutMs: 120_000,
    });
    if (reload.code !== 0) {
      throw new Error(`exit reload sidecars: ${reload.stderr}`);
    }
  }

  recordRelayBackupRows(opts.db, opts.relayPairId, stamp);
  return { backupStamp: stamp };
}