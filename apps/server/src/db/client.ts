import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrate } from "./migrate";
import { finalizeDatabaseSecrets } from "./migrateSecretFields";
import {
  deleteExpiredSessions,
  startSessionCleanupTimer,
} from "../auth/session";

export function openDatabase(
  path: string,
  masterKey?: Uint8Array,
  opts?: { readonly?: boolean; skipMigrate?: boolean },
): Database {
  const readonly = opts?.readonly === true;
  if (!readonly) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path);
  db.exec("PRAGMA foreign_keys = ON;");
  if (!readonly && !opts?.skipMigrate) {
    migrate(db);
  }
  if (masterKey && !readonly) {
    prepareDatabaseForRuntime(db, masterKey, { startTimer: true });
  }
  return db;
}

export function skipStartupWritesEnabled(): boolean {
  const v = process.env.VPN_MANAGER_SKIP_STARTUP_WRITES?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function readOnlyRuntimeEnabled(): boolean {
  const v = process.env.VPN_MANAGER_READONLY?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function prepareDatabaseForRuntime(
  db: Database,
  masterKey: Uint8Array,
  opts?: { startTimer?: boolean },
): void {
  finalizeDatabaseSecrets(db, masterKey);
  deleteExpiredSessions(db);
  if (opts?.startTimer) {
    startSessionCleanupTimer(db);
  }
}
