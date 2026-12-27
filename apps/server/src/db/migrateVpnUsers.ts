import type { Database } from "bun:sqlite";
import { getFieldCodec } from "./fieldCodec";
import { decodeRelaySubscriberToken } from "./relaySubscriberSecrets";
import { findVpnUserIdBySubscriptionToken, insertVpnUserWithToken } from "./vpnUserTokens";

type SubBackfillRow = {
  id: number;
  relay_pair_id: number;
  display_name: string;
  token: string;
  disabled: number;
  entry_profile_id: number;
  exit_profile_id: number;
};

function findChainIdForHopPair(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
): number | null {
  const row = db
    .query<{ chain_id: number }, [number, number]>(
      `SELECT h0.chain_id
       FROM chain_hops h0
       JOIN chain_hops h1 ON h1.chain_id = h0.chain_id AND h1.position = 1
       WHERE h0.position = 0
         AND h0.vpn_profile_id = ?
         AND h1.vpn_profile_id = ?
         AND (SELECT COUNT(*) FROM chain_hops hx WHERE hx.chain_id = h0.chain_id) = 2
       ORDER BY h0.chain_id ASC
       LIMIT 1`,
    )
    .get(entryProfileId, exitProfileId);
  return row?.chain_id ?? null;
}

/**
 * Idempotently backfill existing relay_subscribers into global vpn_users + vpn_user_chains,
 * preserving each subscriber's existing token as their unified subscription_token when unused.
 */
export function backfillVpnUsersFromRelaySubscribers(db: Database): void {
  if (!getFieldCodec(db)) {
    return;
  }
  const hasRelaySubs = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_subscribers'",
    )
    .get();
  if (!hasRelaySubs) {
    return;
  }

  const unlinked = db
    .query<SubBackfillRow, []>(
      `SELECT rs.id, rs.relay_pair_id, rs.display_name, rs.token, rs.disabled,
              rp.entry_profile_id, rp.exit_profile_id
       FROM relay_subscribers rs
       JOIN relay_pairs rp ON rp.id = rs.relay_pair_id
       WHERE NOT EXISTS (
         SELECT 1 FROM vpn_user_chains vuc WHERE vuc.relay_subscriber_id = rs.id
       )
       ORDER BY rs.id ASC`,
    )
    .all();

  for (const sub of unlinked) {
    const chainId = findChainIdForHopPair(db, sub.entry_profile_id, sub.exit_profile_id);
    if (chainId === null) {
      continue;
    }

    const plainToken = decodeRelaySubscriberToken(db, sub.token);
    const existingId = findVpnUserIdBySubscriptionToken(db, plainToken);

    let userId: string;
    if (existingId) {
      userId = existingId;
    } else {
      userId = crypto.randomUUID();
      insertVpnUserWithToken(db, {
        id: userId,
        name: sub.display_name,
        subscriptionToken: plainToken,
        enabled: sub.disabled === 0,
      });
    }
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, chain_id) DO UPDATE SET
         relay_subscriber_id = COALESCE(vpn_user_chains.relay_subscriber_id, excluded.relay_subscriber_id)`,
    ).run(userId, chainId, sub.id);
  }
}

export function migrateVpnUsersIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS vpn_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  subscription_token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vpn_user_chains (
  user_id TEXT NOT NULL REFERENCES vpn_users(id) ON DELETE CASCADE,
  chain_id INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
  relay_subscriber_id INTEGER REFERENCES relay_subscribers(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, chain_id)
);
`);
}
