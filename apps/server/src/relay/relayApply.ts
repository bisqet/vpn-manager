import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import { buildEntryRelayApplyPhases, buildExitRelayApplyPhases } from "./applyPhases";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { recordRelayBackupRows } from "./relayHealth";
import type { RelayPairConfig } from "./types";

const sftpUpload = buildSftpUploadFn();

function toSftpFiles(map: Record<string, string>): SftpUploadFile[] {
  return Object.entries(map).map(([remotePath, content]) => ({
    remotePath,
    content,
    mode: remotePath.endsWith(".sh") || remotePath.endsWith(".py") ? 0o755 : 0o644,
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
  const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);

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
  await sftpUpload(exitConn, toSftpFiles(renderExitRelayFiles(config, secrets).files), opts.sshExec);

  for (const phase of buildEntryRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id !== "backup" && phase.id !== "install_bins" && phase.id !== "deploy_configs") {
      const r = await opts.sshExec({ ...entryConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`entry ${phase.id}: ${r.stderr}`);
    }
  }
  for (const phase of buildExitRelayApplyPhases({ backupStamp: stamp })) {
    if (phase.id !== "backup" && phase.id !== "install_bins" && phase.id !== "deploy_configs") {
      const r = await opts.sshExec({ ...exitConn, remoteScript: phase.script, timeoutMs: 300_000 });
      if (r.code !== 0) throw new Error(`exit ${phase.id}: ${r.stderr}`);
    }
  }

  recordRelayBackupRows(opts.db, opts.relayPairId, stamp);
  return { backupStamp: stamp };
}