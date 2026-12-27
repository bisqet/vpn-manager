import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrate } from "./migrate";
import {
  finalizeDatabaseSecrets,
  sweepPlaintextProtectedFields,
} from "./migrateSecretFields";
import { attachFieldCodec, getFieldCodec } from "./fieldCodec";
import {
  deleteExpiredSessions,
  startSessionCleanupTimer,
} from "../auth/session";

export function openDatabase(path: string, masterKey?: Uint8Array): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  if (masterKey) {
    prepareDatabaseForRuntime(db, masterKey, { startTimer: true });
  }
  return db;
}

export function prepareDatabaseForRuntime(
  db: Database,
  masterKey: Uint8Array,
  opts?: { startTimer?: boolean },
): void {
  if (!getFieldCodec(db)) {
    finalizeDatabaseSecrets(db, masterKey);
    deleteExpiredSessions(db);
    if (opts?.startTimer) {
      startSessionCleanupTimer(db);
    }
    return;
  }
  attachFieldCodec(db, masterKey);
  sweepPlaintextProtectedFields(db);
  deleteExpiredSessions(db);
}
