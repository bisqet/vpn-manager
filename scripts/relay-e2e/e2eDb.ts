import type { Database } from "bun:sqlite";
import { Database as SqliteDatabase } from "bun:sqlite";
import { migrate } from "../../apps/server/src/db/migrate";
import { attachFieldCodec } from "../../apps/server/src/db/fieldCodec";
import { sweepPlaintextProtectedFields } from "../../apps/server/src/db/migrateSecretFields";

/** Open an e2e SQLite DB with schema migration and field codec attached. */
/** Entry-hop routing profile for a relay pair (not another chain sharing the same entry VPN). */
export function entryRoutingProfileIdForRelayPair(db: Database, pairId: number): number | null {
  const row = db
    .query<{ id: number }, [number]>(
      `SELECT rprof.id
       FROM relay_pairs p
       JOIN chain_hops h0 ON h0.vpn_profile_id = p.entry_profile_id AND h0.position = 0
       JOIN chain_hops h1
         ON h1.chain_id = h0.chain_id
        AND h1.vpn_profile_id = p.exit_profile_id
        AND h1.position = 1
       JOIN routing_profiles rprof ON rprof.chain_hop_id = h0.id
       WHERE p.id = ?
         AND (SELECT COUNT(*) FROM chain_hops hx WHERE hx.chain_id = h0.chain_id) = 2
       LIMIT 1`,
    )
    .get(pairId);
  return row?.id ?? null;
}

export function openE2eDatabase(dbPath: string, masterKey: Uint8Array): Database {
  const db = new SqliteDatabase(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  attachFieldCodec(db, masterKey);
  sweepPlaintextProtectedFields(db);
  return db;
}