import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { buildRelayRollbackScript } from "../relay/relayRollback";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../relay/types";
import { probeRelayPairHealth } from "../relay/relayHealth";
import { assertCanMutateRemoteNode } from "../panel/panelRemoteFence";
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
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  return { host: endpoint.host, port: endpoint.port, user: p.ssh_user, password };
}

export async function rollbackRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  stamp: string;
  side: "entry" | "exit" | "both";
  sshExec: SshExecFn;
}): Promise<void> {
  const row = opts.db
    .query<
      {
        entry_profile_id: number;
        exit_profile_id: number;
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const backup = opts.db
    .query<{ id: number }, [number, string]>(
      `SELECT id FROM relay_backups WHERE relay_pair_id = ? AND stamp = ? LIMIT 1`,
    )
    .get(opts.relayPairId, opts.stamp);
  if (!backup) throw new Error("unknown backup stamp");

  const sides: ("entry" | "exit")[] =
    opts.side === "both" ? ["entry", "exit"] : [opts.side];

  for (const side of sides) {
    const profileId = side === "entry" ? row.entry_profile_id : row.exit_profile_id;
    const conn = await profileConn(opts.db, opts.masterKey, profileId);
    await assertCanMutateRemoteNode({
      db: opts.db,
      sshExec: opts.sshExec,
      ssh: conn,
    });
    const r = await opts.sshExec({
      ...conn,
      remoteScript: buildRelayRollbackScript(opts.stamp, side, config, secrets),
      timeoutMs: 180_000,
    });
    if (r.code !== 0) throw new Error(`${side} rollback: ${r.stderr || r.stdout}`);
  }

  await probeRelayPairHealth({
    db: opts.db,
    masterKey: opts.masterKey,
    relayPairId: opts.relayPairId,
    sshExec: opts.sshExec,
  });
}