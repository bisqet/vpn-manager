import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import { buildEntryRelayApplyPhases, buildExitRelayApplyPhases } from "./applyPhases";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { decryptRelaySecrets, encryptRelaySecrets } from "./relaySecretsCrypto";
import { recordRelayBackupRows } from "./relayHealth";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";
import { provisionRelayExitPanel } from "./relayPanelProvision";
import { decryptXuiSecretsJson } from "../crypto/xuiSecrets";
import { buildPanelHttpsUrl } from "../net/panelAddress";
import type { RelayPairConfig } from "./types";

const sftpUpload = buildSftpUploadFn();

function sftpFileMode(remotePath: string, content: string): number {
  if (remotePath.endsWith(".sh") || remotePath.endsWith(".py")) return 0o755;
  if (
    (remotePath.startsWith("/usr/local/bin/") || remotePath.startsWith("/usr/local/sbin/")) &&
    content.startsWith("#!")
  ) {
    return 0o755;
  }
  return 0o644;
}

function toSftpFiles(map: Record<string, string>): SftpUploadFile[] {
  return Object.entries(map).map(([remotePath, content]) => ({
    remotePath,
    content,
    mode: sftpFileMode(remotePath, content),
  }));
}

export async function applyRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<{ backupStamp: string }> {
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
  const entryConn = {
    host: entryProfile.host,
    port: entryProfile.ssh_port,
    user: entryProfile.ssh_user,
    password: entryPass,
    timeoutMs: 300_000,
  };
  const exitConn = {
    host: exitProfile.host,
    port: exitProfile.ssh_port,
    user: exitProfile.ssh_user,
    password: exitPass,
    timeoutMs: 300_000,
  };

  for (const phase of buildEntryRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id === "backup" || phase.id === "install_bins") {
      const r = await opts.sshExec({ ...entryConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`entry ${phase.id}: ${r.stderr}`);
    }
  }
  for (const phase of buildExitRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id === "backup" || phase.id === "install_bins") {
      const r = await opts.sshExec({ ...exitConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`exit ${phase.id}: ${r.stderr}`);
    }
  }

  await sftpUpload(entryConn, toSftpFiles(renderEntryRelayFiles(config, secrets).files), opts.sshExec);
  let e2eXrayJson: string | undefined;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
    const subs = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => ({
      token: s.token,
      displayName: s.display_name,
      disabled: s.disabled === 1,
    }));
    const local = await provisionRelayExitLocalPanel({ config, secrets, subscribers: subs });
    secrets = local.secrets;
    e2eXrayJson = local.xrayJson;
  }
  const exitDeploy = await buildExitDeploySftpFiles({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config,
    secrets,
  });
  secrets = exitDeploy.secrets;
  const exitFiles = {
    ...renderExitRelayFiles(config, secrets).files,
    ...exitDeploy.files,
  };
  if (e2eXrayJson) {
    exitFiles["/usr/local/etc/xray/e2e-config.json"] = e2eXrayJson;
  }
  await sftpUpload(exitConn, toSftpFiles(exitFiles), opts.sshExec);

  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  if (dockerE2e) {
    const exitDeploy = buildExitRelayApplyPhases({ backupStamp: stamp }).find((p) => p.id === "deploy_configs");
    if (exitDeploy) {
      const r = await opts.sshExec({ ...exitConn, remoteScript: exitDeploy.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`exit deploy_configs: ${r.stderr}`);
    }
    await opts.sshExec({
      ...exitConn,
      remoteScript: "pkill -x rathole 2>/dev/null || true",
      timeoutMs: 30_000,
    });
  }

  for (const phase of buildEntryRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id !== "backup" && phase.id !== "install_bins" && phase.id !== "deploy_configs") {
      const r = await opts.sshExec({ ...entryConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`entry ${phase.id}: ${r.stderr}`);
    }
  }
  for (const phase of buildExitRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id === "backup" || phase.id === "install_bins") continue;
    if (dockerE2e && phase.id === "deploy_configs") continue;
    if (phase.id === "deploy_configs") {
      const r = await opts.sshExec({ ...exitConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`exit ${phase.id}: ${r.stderr}`);
      continue;
    }
    const r = await opts.sshExec({ ...exitConn, remoteScript: phase.script, timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`exit ${phase.id}: ${r.stderr}`);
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
    process.env.RELAY_E2E_LOCAL_XRAY !== "1" &&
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

  recordRelayBackupRows(opts.db, opts.relayPairId, stamp);
  return { backupStamp: stamp };
}