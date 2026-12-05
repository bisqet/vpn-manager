import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import { decryptXuiSecretsJson } from "../crypto/xuiSecrets";
import { buildPanelHttpsUrl } from "../net/panelAddress";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";
import { provisionRelayExitPanel } from "./relayPanelProvision";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { decryptRelaySecrets, encryptRelaySecrets } from "./relaySecretsCrypto";
import { fetchRemoteFiles } from "./relayRemote";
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

async function exitSshConn(db: Database, masterKey: Uint8Array, exitProfileId: number) {
  const exitProfile = db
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
    .get(exitProfileId)!;
  const password = await decryptVpnPassword(
    masterKey,
    exitProfile.ssh_password_ciphertext,
    exitProfile.ssh_password_nonce,
  );
  return {
    host: exitProfile.host,
    port: exitProfile.ssh_port,
    user: exitProfile.ssh_user,
    password,
    timeoutMs: 120_000,
  };
}

/** Push subscriber sidecar auth, subs tree, and panel clients after CRUD (when pair is applied). */
export async function syncRelayExitSubscribers(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<void> {
  const row = opts.db
    .query<
      {
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        exit_profile_id: number;
        apply_status: string;
      },
      [number]
    >("SELECT config_json, secrets_ciphertext, secrets_nonce, exit_profile_id, apply_status FROM relay_pairs WHERE id = ?")
    .get(opts.relayPairId);
  if (!row?.secrets_ciphertext || row.apply_status !== "applied") return;

  const config = JSON.parse(row.config_json) as RelayPairConfig;
  let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const exitConn = await exitSshConn(opts.db, opts.masterKey, row.exit_profile_id);

  const e2eXrayPath = "/usr/local/etc/xray/e2e-config.json";
  let e2eXrayJson: string | undefined;
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
    const existingE2e = await fetchRemoteFiles(opts.sshExec, exitConn, [e2eXrayPath]);
    const onHost = existingE2e[e2eXrayPath];
    if (onHost !== undefined && onHost.length > 0) {
      e2eXrayJson = onHost;
    } else {
      const subs = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const local = await provisionRelayExitLocalPanel({ config, secrets, subscribers: subs });
      secrets = local.secrets;
      e2eXrayJson = local.xrayJson;
    }
  }

  const exitDeploy = await buildExitDeploySftpFiles({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config,
    secrets,
  });
  secrets = exitDeploy.secrets;
  const exitUpload: Record<string, string> = { ...exitDeploy.files };
  if (e2eXrayJson) {
    exitUpload["/usr/local/etc/xray/e2e-config.json"] = e2eXrayJson;
  }
  await sftpUpload(exitConn, toSftpFiles(exitUpload), opts.sshExec);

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
}

export function refreshRelaySubscriberArtifactsInDb(opts: {
  db: Database;
  relayPairId: number;
  subId: number;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
}): void {
  const sub = opts.db
    .query<
      { display_name: string; token: string; amneziawg_config: string | null },
      [number, number]
    >(`SELECT display_name, token, amneziawg_config FROM relay_subscribers WHERE id = ? AND relay_pair_id = ?`)
    .get(opts.subId, opts.relayPairId);
  if (!sub) return;
  const built = enrichRelaySubscriberArtifacts(
    opts.config,
    opts.secrets,
    { displayName: sub.display_name, token: sub.token },
    buildRelaySubscriberArtifacts(opts.config, opts.secrets, {
      displayName: sub.display_name,
      token: sub.token,
      amneziawgConfig: sub.amneziawg_config ?? undefined,
    }),
  );
  opts.db
    .query(
      `UPDATE relay_subscribers SET links_b64_lines = ?, xray_json = ?, singbox_json = ?, clash_json = ?, amneziawg_config = COALESCE(amneziawg_config, ?), updated_at = datetime('now') WHERE id = ?`,
    )
    .run(
      built.linksB64Lines,
      JSON.stringify(built.xray),
      JSON.stringify(built.singbox),
      built.clash ? JSON.stringify(built.clash) : null,
      built.amneziawgConfig ?? null,
      opts.subId,
    );
}