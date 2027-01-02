import type { Database } from "bun:sqlite";
import {
  findRelaySubscriberIdByToken,
  getRelaySubscriberRowById,
  insertRelaySubscriber,
  updateRelaySubscriberArtifacts,
  updateRelaySubscriberToken,
} from "../db/relaySubscriberSecrets";
import { ensureVisionRealityMaterial } from "../relay/keys";
import { loadChainRouting } from "../relay/chainRoutingCompile";
import { buildRelaySubscriberArtifacts } from "../relay/relayExitSubscriptionBuild";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import {
  applyRelayPairAfterSubscriberChange,
  subscriberApplyBlockedReason,
} from "../relay/relaySubscriberApply";
import type { RelaySubscriberMutation } from "../relay/relaySubscriberDesired";
import {
  loadChainEnabledRelayProfileKinds,
  resolveEffectiveRelayProfileKinds,
} from "../relay/chainEnabledRelayProfiles";
import { enrichRelaySubscriberArtifacts } from "../relay/relaySubscriberRealityEnrich";
import { relayPairConfigSchema, type RelayPairConfig } from "../relay/types";
import type { SshExecFn } from "../vpn/sshExec";
import { getVpnUserWithTokenById, mapVpnUserRowWithToken } from "../db/vpnUserTokens";
import { userLimitBlockReason } from "./userLimitEnforcement";

export type ChainSyncResult = {
  chainId: number;
  chainName: string;
  relayPairId: number | null;
  status: "synced" | "pending_apply" | "needs_sync" | "no_relay" | "error";
  detail?: string;
};

type PairForChainRow = {
  chain_id: number;
  chain_name: string;
  pair_id: number;
  config_json: string;
  secrets_ciphertext: Uint8Array | null;
  secrets_nonce: Uint8Array | null;
  exit_profile_id: number;
  apply_status: string;
};

function exitProfilePanelReady(db: Database, exitProfileId: number): boolean {
  const row = db
    .query<
      {
        operational_status: string;
        xui_secrets_ciphertext: Uint8Array | null;
        xui_secrets_nonce: Uint8Array | null;
      },
      [number]
    >(
      "SELECT operational_status, xui_secrets_ciphertext, xui_secrets_nonce FROM vpn_profiles WHERE id = ?",
    )
    .get(exitProfileId);
  return Boolean(
    row?.operational_status === "working" && row.xui_secrets_ciphertext && row.xui_secrets_nonce,
  );
}

export function findRelayPairForChain(db: Database, chainId: number): PairForChainRow | null {
  const row = db
    .query<PairForChainRow, [number]>(
      `SELECT
         c.id AS chain_id,
         c.name AS chain_name,
         rp.id AS pair_id,
         rp.config_json,
         rp.secrets_ciphertext,
         rp.secrets_nonce,
         rp.exit_profile_id,
         rp.apply_status
       FROM chains c
       JOIN chain_hops h0 ON h0.chain_id = c.id AND h0.position = 0
       JOIN chain_hops h1 ON h1.chain_id = c.id AND h1.position = 1
       JOIN relay_pairs rp ON rp.entry_profile_id = h0.vpn_profile_id AND rp.exit_profile_id = h1.vpn_profile_id
       WHERE c.id = ?
         AND (SELECT COUNT(*) FROM chain_hops hx WHERE hx.chain_id = c.id) = 2
       LIMIT 1`,
    )
    .get(chainId);
  return row ?? null;
}

function pickAvailableSubscriberToken(db: Database, preferredToken: string): string {
  const existing = findRelaySubscriberIdByToken(db, preferredToken);
  if (existing === null) {
    return preferredToken;
  }
  return crypto.randomUUID();
}

async function buildArtifactsForPair(
  db: Database,
  masterKey: Uint8Array,
  pair: PairForChainRow,
  displayName: string,
  token: string,
): Promise<{
  linksB64Lines: string;
  xrayJson: string;
  singboxJson: string;
  clashJson: string | null;
}> {
  if (!pair.secrets_ciphertext || !pair.secrets_nonce) {
    return {
      linksB64Lines: "",
      xrayJson: "{}",
      singboxJson: "{}",
      clashJson: null,
    };
  }
  const pairConfig: RelayPairConfig = relayPairConfigSchema.parse(JSON.parse(pair.config_json));
  let pairSecrets = await decryptRelaySecrets(masterKey, pair.secrets_ciphertext, pair.secrets_nonce);
  if (!pairConfig.adoption && !pairSecrets.panelRealityByTag?.["relay-vision"]) {
    pairSecrets = await ensureVisionRealityMaterial(pairSecrets);
    const enc = await encryptRelaySecrets(masterKey, pairSecrets);
    db.query(
      "UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?",
    ).run(enc.ciphertext, enc.nonce, pair.pair_id);
  }
  const storedKinds = loadChainEnabledRelayProfileKinds(db, pair.chain_id);
  const profileKindFilter = resolveEffectiveRelayProfileKinds({
    stored: storedKinds,
    config: pairConfig,
    secrets: pairSecrets,
  });
  const entryRouting = loadChainRouting(db, pair.chain_id).entry;
  const subscriberInput = { displayName, token, profileKindFilter, entryRouting };
  const built = enrichRelaySubscriberArtifacts(
    pairConfig,
    pairSecrets,
    subscriberInput,
    buildRelaySubscriberArtifacts(pairConfig, pairSecrets, subscriberInput),
    { db, pairId: pair.pair_id },
  );
  return {
    linksB64Lines: built.linksB64Lines,
    xrayJson: JSON.stringify(built.xray),
    singboxJson: JSON.stringify(built.singbox),
    clashJson: built.clash ? JSON.stringify(built.clash) : null,
  };
}

function relaySyncPreApplyResult(
  db: Database,
  sshExec: SshExecFn | undefined,
  pair: PairForChainRow,
): ChainSyncResult | null {
  if (pair.apply_status !== "applied") {
    return {
      chainId: pair.chain_id,
      chainName: pair.chain_name,
      relayPairId: pair.pair_id,
      status: "pending_apply",
      detail: `Chain is ${pair.apply_status}; credentials will sync when applied.`,
    };
  }
  const config = relayPairConfigSchema.parse(JSON.parse(pair.config_json));
  const blocked = subscriberApplyBlockedReason({
    config,
    sshExec,
    exitPanelOperational: exitProfilePanelReady(db, pair.exit_profile_id),
    dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
  });
  if (blocked || !sshExec) {
    return {
      chainId: pair.chain_id,
      chainName: pair.chain_name,
      relayPairId: pair.pair_id,
      status: "needs_sync",
      detail: blocked ?? "SSH is not configured.",
    };
  }
  return null;
}

export function scheduleBackgroundChainSync(
  context: string,
  work: () => Promise<ChainSyncResult>,
): void {
  void work()
    .then((result) => {
      if (result.status === "error") {
        console.error(
          `[vpn-users] background relay sync failed (${context}):`,
          result.detail ?? "unknown error",
        );
      }
    })
    .catch((err) => {
      console.error(
        `[vpn-users] background relay sync error (${context}):`,
        err instanceof Error ? err.message : String(err),
      );
    });
}

async function finishRelaySyncAfterDbChange(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  pair: PairForChainRow;
  mutation?: RelaySubscriberMutation;
  deferRelayApply?: boolean;
  context: string;
}): Promise<ChainSyncResult> {
  const { db, masterKey, sshExec, pair, mutation, deferRelayApply, context } = input;
  const pre = relaySyncPreApplyResult(db, sshExec, pair);
  if (pre) return pre;
  if (deferRelayApply) {
    scheduleBackgroundChainSync(context, () =>
      syncRelayPairMutation({ db, masterKey, sshExec, pair, mutation }),
    );
    return {
      chainId: pair.chain_id,
      chainName: pair.chain_name,
      relayPairId: pair.pair_id,
      status: "needs_sync",
      detail: "Relay apply scheduled in background.",
    };
  }
  return syncRelayPairMutation({ db, masterKey, sshExec, pair, mutation });
}

export async function syncRelayPairMutation(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  pair: PairForChainRow;
  mutation?: RelaySubscriberMutation;
}): Promise<ChainSyncResult> {
  const { db, masterKey, sshExec, pair, mutation } = input;
  const pre = relaySyncPreApplyResult(db, sshExec, pair);
  if (pre) return pre;
  try {
    await applyRelayPairAfterSubscriberChange({
      db,
      masterKey,
      relayPairId: pair.pair_id,
      sshExec,
      mutation,
    });
    return {
      chainId: pair.chain_id,
      chainName: pair.chain_name,
      relayPairId: pair.pair_id,
      status: "synced",
    };
  } catch (e) {
    return {
      chainId: pair.chain_id,
      chainName: pair.chain_name,
      relayPairId: pair.pair_id,
      status: "error",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function grantUserChainAccess(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId: string;
  userName: string;
  userSubscriptionToken: string;
  userEnabled: boolean;
  chainId: number;
  deferRelayApply?: boolean;
}): Promise<ChainSyncResult> {
  const {
    db,
    masterKey,
    sshExec,
    userId,
    userName,
    userSubscriptionToken,
    userEnabled,
    chainId,
    deferRelayApply,
  } = input;
  const chainRow = db
    .query<{ id: number; name: string }, [number]>("SELECT id, name FROM chains WHERE id = ?")
    .get(chainId);
  if (!chainRow) {
    return {
      chainId,
      chainName: `Chain #${chainId}`,
      relayPairId: null,
      status: "error",
      detail: "Chain not found",
    };
  }

  const pair = findRelayPairForChain(db, chainId);
  if (!pair) {
    db.query(
      `INSERT OR IGNORE INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
       VALUES (?, ?, NULL)`,
    ).run(userId, chainId);
    return {
      chainId,
      chainName: chainRow.name,
      relayPairId: null,
      status: "no_relay",
      detail: "Chain has no relay pair yet; link saved.",
    };
  }

  const existingLink = db
    .query<{ relay_subscriber_id: number | null }, [string, number]>(
      "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?",
    )
    .get(userId, chainId);

  let subId = existingLink?.relay_subscriber_id ?? null;
  if (subId !== null) {
    const stillExists = db
      .query<{ id: number }, [number]>("SELECT id FROM relay_subscribers WHERE id = ?")
      .get(subId);
    if (!stillExists) subId = null;
  }

  const userLimits = db
    .query<
      {
        upload_bytes: number;
        download_bytes: number;
        traffic_limit_bytes: number;
        expire_at: number;
      },
      [string]
    >(
      `SELECT upload_bytes, download_bytes, traffic_limit_bytes, expire_at FROM vpn_users WHERE id = ?`,
    )
    .get(userId);
  const limitBlockedNow = userLimits ? userLimitBlockReason(userLimits) !== null : false;

  let mutation: RelaySubscriberMutation;
  if (subId === null) {
    const subToken = pickAvailableSubscriberToken(db, userSubscriptionToken);
    const artifacts = await buildArtifactsForPair(db, masterKey, pair, userName, subToken);
    const subscriberEnabled = userEnabled && !limitBlockedNow;
    subId = insertRelaySubscriber(db, {
      relayPairId: pair.pair_id,
      displayName: userName,
      token: subToken,
      linksB64Lines: artifacts.linksB64Lines,
      xrayJson: artifacts.xrayJson,
      singboxJson: artifacts.singboxJson,
      clashJson: artifacts.clashJson,
      disabled: subscriberEnabled ? 0 : 1,
    });
    if (userLimits) {
      db.query(
        `UPDATE relay_subscribers
         SET traffic_total = ?, traffic_expire = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(userLimits.traffic_limit_bytes, userLimits.expire_at, subId);
    }
    if (limitBlockedNow) {
      db.query(
        "UPDATE vpn_users SET limit_blocked = 1, updated_at = datetime('now') WHERE id = ?",
      ).run(userId);
    }
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, chain_id) DO UPDATE SET relay_subscriber_id = excluded.relay_subscriber_id`,
    ).run(userId, chainId, subId);
    mutation = { kind: "add", subId };
  } else {
    mutation = { kind: "update", subId };
  }

  return finishRelaySyncAfterDbChange({
    db,
    masterKey,
    sshExec,
    pair,
    mutation,
    deferRelayApply,
    context: `grant user=${userId} chain=${chainId}`,
  });
}

export async function provisionPendingRelaySubscribersForChain(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  chainId: number;
  deferRelayApply?: boolean;
}): Promise<ChainSyncResult[]> {
  const pending = input.db
    .query<
      { user_id: string; name: string; subscription_token: string; enabled: number },
      [number]
    >(
      `SELECT u.id AS user_id, u.name, u.subscription_token, u.enabled
       FROM vpn_user_chains vuc
       JOIN vpn_users u ON u.id = vuc.user_id
       WHERE vuc.chain_id = ? AND vuc.relay_subscriber_id IS NULL`,
    )
    .all(input.chainId);

  const chainRow = input.db
    .query<{ name: string }, [number]>("SELECT name FROM chains WHERE id = ?")
    .get(input.chainId);
  const chainName = chainRow?.name ?? `Chain #${input.chainId}`;

  const results: ChainSyncResult[] = [];
  for (const row of pending) {
    try {
      const withToken = mapVpnUserRowWithToken(input.db, {
        id: row.user_id,
        name: row.name,
        subscription_token: row.subscription_token,
        enabled: row.enabled,
        upload_bytes: 0,
        download_bytes: 0,
        traffic_limit_bytes: 0,
        expire_at: 0,
        last_seen_at: null,
        online_connections: 0,
        stats_updated_at: null,
        limit_blocked: 0,
        created_at: "",
        updated_at: "",
      });
      results.push(
        await grantUserChainAccess({
          db: input.db,
          masterKey: input.masterKey,
          sshExec: input.sshExec,
          userId: row.user_id,
          userName: row.name,
          userSubscriptionToken: withToken.subscription_token,
          userEnabled: row.enabled === 1,
          chainId: input.chainId,
          deferRelayApply: input.deferRelayApply,
        }),
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(
        `[vpn-users] pending relay subscriber provision failed (chain=${input.chainId} user=${row.user_id}):`,
        detail,
      );
      results.push({
        chainId: input.chainId,
        chainName,
        relayPairId: null,
        status: "error",
        detail,
      });
    }
  }
  return results;
}

export async function revokeUserChainAccess(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId: string;
  chainId: number;
  deferRelayApply?: boolean;
}): Promise<ChainSyncResult> {
  const { db, masterKey, sshExec, userId, chainId, deferRelayApply } = input;
  const link = db
    .query<{ relay_subscriber_id: number | null }, [string, number]>(
      "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?",
    )
    .get(userId, chainId);
  const chainRow = db
    .query<{ id: number; name: string }, [number]>("SELECT id, name FROM chains WHERE id = ?")
    .get(chainId);
  const chainName = chainRow?.name ?? `Chain #${chainId}`;

  db.query("DELETE FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?").run(userId, chainId);

  if (!link?.relay_subscriber_id) {
    return {
      chainId,
      chainName,
      relayPairId: null,
      status: "no_relay",
    };
  }

  const subRow = getRelaySubscriberRowById(db, link.relay_subscriber_id);

  if (!subRow?.id || !subRow.relay_pair_id) {
    return {
      chainId,
      chainName,
      relayPairId: null,
      status: "no_relay",
    };
  }

  const pair = findRelayPairForChain(db, chainId);
  db.query("DELETE FROM relay_subscribers WHERE id = ?").run(subRow.id!);

  if (!pair) {
    return {
      chainId,
      chainName,
      relayPairId: subRow.relay_pair_id!,
      status: "no_relay",
    };
  }

  return finishRelaySyncAfterDbChange({
    db,
    masterKey,
    sshExec,
    pair,
    mutation: {
      kind: "remove",
      subId: subRow.id!,
      token: subRow.token,
      displayName: subRow.display_name,
    },
    deferRelayApply,
    context: `revoke user=${userId} chain=${chainId}`,
  });
}

export async function updateUserEnabledOnChains(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId: string;
  enabled: boolean;
  deferRelayApply?: boolean;
}): Promise<ChainSyncResult[]> {
  const { db, masterKey, sshExec, userId, enabled, deferRelayApply } = input;
  const links = db
    .query<{ chain_id: number; relay_subscriber_id: number | null }, [string]>(
      "SELECT chain_id, relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? ORDER BY chain_id ASC",
    )
    .all(userId);

  const userRow = getVpnUserWithTokenById(db, userId);
  const limitBlocked = userRow ? userLimitBlockReason(userRow) !== null : false;
  if (enabled && limitBlocked) {
    db.query(
      "UPDATE vpn_users SET limit_blocked = 1, updated_at = datetime('now') WHERE id = ?",
    ).run(userId);
  }

  const results: ChainSyncResult[] = [];
  for (const link of links) {
    if (!link.relay_subscriber_id) continue;
    const subscriberDisabled = enabled && !limitBlocked ? 0 : 1;
    db.query(
      "UPDATE relay_subscribers SET disabled = ?, updated_at = datetime('now') WHERE id = ?",
    ).run(subscriberDisabled, link.relay_subscriber_id);
    const pair = findRelayPairForChain(db, link.chain_id);
    if (!pair) continue;
    results.push(
      await finishRelaySyncAfterDbChange({
        db,
        masterKey,
        sshExec,
        pair,
        mutation: {
          kind: "disable",
          subId: link.relay_subscriber_id,
          enabled: subscriberDisabled === 0,
        },
        deferRelayApply,
        context: `toggle user=${userId} chain=${link.chain_id}`,
      }),
    );
  }
  return results;
}

export async function rotateUserTokensOnChains(input: {
  db: Database;
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  userId: string;
  userName: string;
  newSubscriptionToken: string;
}): Promise<ChainSyncResult[]> {
  const { db, masterKey, sshExec, userId, userName, newSubscriptionToken } = input;
  const links = db
    .query<{ chain_id: number; relay_subscriber_id: number | null }, [string]>(
      "SELECT chain_id, relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? ORDER BY chain_id ASC",
    )
    .all(userId);

  const results: ChainSyncResult[] = [];
  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    if (!link.relay_subscriber_id) continue;
    const subRow = getRelaySubscriberRowById(db, link.relay_subscriber_id);
    if (!subRow?.id) continue;
    const pair = findRelayPairForChain(db, link.chain_id);
    if (!pair) continue;

    const previousToken = subRow.token;
    const nextToken =
      i === 0 ? pickAvailableSubscriberToken(db, newSubscriptionToken) : crypto.randomUUID();
    const artifacts = await buildArtifactsForPair(db, masterKey, pair, userName, nextToken);
    updateRelaySubscriberToken(db, subRow.id, nextToken);
    db.query(
      `UPDATE relay_subscribers SET display_name = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(userName, subRow.id);
    updateRelaySubscriberArtifacts(db, subRow.id, {
      linksB64Lines: artifacts.linksB64Lines,
      xrayJson: artifacts.xrayJson,
      singboxJson: artifacts.singboxJson,
      clashJson: artifacts.clashJson,
    });

    results.push(
      await syncRelayPairMutation({
        db,
        masterKey,
        sshExec,
        pair,
        mutation: { kind: "rotate", subId: subRow.id, previousToken },
      }),
    );
  }
  return results;
}
