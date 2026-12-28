import { Database } from "bun:sqlite";
import { migrate } from "../../apps/server/src/db/migrate";
import { attachFieldCodec } from "../../apps/server/src/db/fieldCodec";
import { sweepPlaintextProtectedFields } from "../../apps/server/src/db/migrateSecretFields";

/** Open an e2e SQLite DB with schema migration and field codec attached. */
export function openE2eDatabase(dbPath: string, masterKey: Uint8Array): Database {
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  attachFieldCodec(db, masterKey);
  sweepPlaintextProtectedFields(db);
  return db;
}