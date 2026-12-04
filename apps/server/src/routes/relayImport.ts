import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import { diffFileMaps, diffHasChanges } from "../relay/fileDiff";
import { ENTRY_IMPORT_PATHS, EXIT_IMPORT_PATHS } from "../relay/liveImportPaths";
import {
  mergeImportedSecrets,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
  parseSubsUsersJson,
} from "../relay/liveImportParse";
import { fetchRemoteFiles } from "../relay/relayRemote";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../relay/renderRelayBundle";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../relay/types";
import type { SshExecFn } from "../vpn/sshExec";

async function profileConn(db: Database, masterKey: Uint8Array, profileId: number) {
  const p = db
    .query<
      {
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >("SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?")
    .get(profileId)!;
  const password = await decryptVpnPassword(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  return { host: p.host, port: p.ssh_port, user: p.ssh_user, password };
}

export async function relayDryRunDiff(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}) {
  const row = opts.db
    .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array; entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT * FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const entryConn = await profileConn(opts.db, opts.masterKey, row.entry_profile_id);
  const exitConn = await profileConn(opts.db, opts.masterKey, row.exit_profile_id);
  const entryActual = await fetchRemoteFiles(opts.sshExec, entryConn, ENTRY_IMPORT_PATHS);
  const exitActual = await fetchRemoteFiles(opts.sshExec, exitConn, EXIT_IMPORT_PATHS);
  const entryDiff = diffFileMaps(renderEntryRelayFiles(config, secrets).files, entryActual);
  const exitDiff = diffFileMaps(renderExitRelayFiles(config, secrets).files, exitActual);
  return { entry: entryDiff, exit: exitDiff, wouldChange: diffHasChanges(entryDiff) || diffHasChanges(exitDiff) };
}

export async function relayImportLive(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  importSubscribers?: boolean;
}) {
  const row = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  const entryConn = await profileConn(opts.db, opts.masterKey, row.entry_profile_id);
  const exitConn = await profileConn(opts.db, opts.masterKey, row.exit_profile_id);
  const entryFiles = await fetchRemoteFiles(opts.sshExec, entryConn, ENTRY_IMPORT_PATHS);
  const exitFiles = await fetchRemoteFiles(opts.sshExec, exitConn, EXIT_IMPORT_PATHS);
  const secrets = mergeImportedSecrets(
    parseSecretsFromEntryFiles(entryFiles),
    parseSecretsFromExitFiles(exitFiles),
  );
  const enc = await encryptRelaySecrets(opts.masterKey, secrets);
  opts.db
    .query(`UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(enc.ciphertext, enc.nonce, opts.relayPairId);
  let imported = 0;
  if (opts.importSubscribers) {
    for (const s of parseSubsUsersJson(exitFiles["/root/vpn-subs/subs-users.json"])) {
      opts.db
        .query(
          `INSERT OR IGNORE INTO relay_subscribers (relay_pair_id, display_name, token) VALUES (?, ?, ?)`,
        )
        .run(opts.relayPairId, s.displayName, s.token);
      imported += 1;
    }
  }
  return { imported };
}