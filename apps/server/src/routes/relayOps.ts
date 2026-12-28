import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { buildRelayRollbackScript } from "../relay/relayRollback";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../relay/types";
import { probeRelayPairHealth } from "../relay/relayHealth";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import type { SshExecFn } from "../vpn/sshExec";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import { isRelayPairStopped } from "../relay/relayPairStopGuards";
import { buildRelayRenderContext } from "../relay/relayRenderContext";
import { listRelaySubscribers } from "../relay/relaySubscriberDb";
import {
  finalizeRelayApplyErrorMessage,
  formatRelayApplyPhaseError,
} from "../relay/relayApplyErrors";
import { usesXrayTieredBackbone } from "../relay/xrayTieredBackbone/transport";

async function profileConn(db: Database, masterKey: Uint8Array, profileId: number) {
  const p = db
    .query<
      {
        label: string | null;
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
    .get(profileId)!;
  const credential = await decryptSshCredential(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  const profileLabel = p.label?.trim() || p.host;
  return {
    host: endpoint.host,
    port: endpoint.port,
    user: p.ssh_user,
    credential,
    profileLabel,
  };
}

export async function rollbackRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  stamp: string;
  side: "entry" | "exit" | "both";
  sshExec: SshExecFn;
}): Promise<void> {
  return withRelayPairMutationLock(opts.relayPairId, () => rollbackRelayPairUnlocked(opts));
}

async function rollbackRelayPairUnlocked(opts: {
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
  if (isRelayPairStopped(opts.db, opts.relayPairId)) {
    throw new Error("chain_stopped");
  }
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const backup = opts.db
    .query<{ id: number }, [number, string]>(
      `SELECT id FROM relay_backups WHERE relay_pair_id = ? AND stamp = ? LIMIT 1`,
    )
    .get(opts.relayPairId, opts.stamp);
  if (!backup) throw new Error("unknown backup stamp");

  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config,
      })
    : undefined;
  const subscriberTokens = listRelaySubscribers(opts.db, opts.relayPairId).map((s) => s.token);
  const redaction = { secrets, subscriberTokens };
  const xrayTieredBackbone = usesXrayTieredBackbone(config);

  const sides: ("entry" | "exit")[] =
    opts.side === "both" ? ["entry", "exit"] : [opts.side];

  for (const side of sides) {
    const profileId = side === "entry" ? row.entry_profile_id : row.exit_profile_id;
    const conn = await profileConn(opts.db, opts.masterKey, profileId);
    await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
    const r = await opts.sshExec({
      host: conn.host,
      port: conn.port,
      user: conn.user,
      credential: conn.credential,
      remoteScript: buildRelayRollbackScript(opts.stamp, side, config, secrets, {
        renderCtx,
        xrayTieredBackbone,
      }),
      timeoutMs: 180_000,
    });
    if (r.code !== 0) {
      const message = formatRelayApplyPhaseError({
        side,
        profileLabel: conn.profileLabel,
        phaseTitle: "Rollback from backup",
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.code,
        redaction,
      });
      throw new Error(finalizeRelayApplyErrorMessage(message, redaction));
    }
  }

  await probeRelayPairHealth({
    db: opts.db,
    masterKey: opts.masterKey,
    relayPairId: opts.relayPairId,
    sshExec: opts.sshExec,
  });
}