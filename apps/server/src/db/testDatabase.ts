import { Database } from "bun:sqlite";
import { migrate } from "./migrate";
import { attachFieldCodec } from "./fieldCodec";
import { finalizeDatabaseSecrets, sweepPlaintextProtectedFields } from "./migrateSecretFields";

const DEV_TEST_MASTER_KEY = new Uint8Array(32);

/** Standard test master key (all zeros). */
export function testMasterKey(): Uint8Array {
  return DEV_TEST_MASTER_KEY;
}

export function migrateTestDatabase(db: Database, masterKey: Uint8Array = DEV_TEST_MASTER_KEY): void {
  migrate(db);
  attachFieldCodec(db, masterKey);
  sweepPlaintextProtectedFields(db);
}

export function openTestDatabase(
  path: string = ":memory:",
  masterKey: Uint8Array = DEV_TEST_MASTER_KEY,
): Database {
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON;");
  migrateTestDatabase(db, masterKey);
  return db;
}

export function finalizeTestDatabaseLikeProduction(
  db: Database,
  masterKey: Uint8Array = DEV_TEST_MASTER_KEY,
): void {
  finalizeDatabaseSecrets(db, masterKey);
}