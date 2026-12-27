import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { decryptProtectedField, encryptProtectedField, tokenLookupHash } from "../crypto/fieldCipher";
import {
  attachFieldCodec,
  requireFieldCodec,
  storedValueStillPlaintext,
} from "./fieldCodec";
import { backfillVpnUsersFromRelaySubscribers } from "./migrateVpnUsers";

const MIGRATION_NAME = "secret_fields_at_rest_v1";

type ColumnMigration = {
  table: string;
  column: string;
  aad: string;
};

const PROTECTED_COLUMNS: ColumnMigration[] = [
  { table: "vpn_users", column: "subscription_token", aad: "vpn_users.subscription_token" },
  { table: "relay_subscribers", column: "token", aad: "relay_subscribers.token" },
  { table: "relay_subscribers", column: "links_b64_lines", aad: "relay_subscribers.links_b64_lines" },
  { table: "relay_subscribers", column: "xray_json", aad: "relay_subscribers.xray_json" },
  { table: "relay_subscribers", column: "singbox_json", aad: "relay_subscribers.singbox_json" },
  { table: "relay_subscribers", column: "clash_json", aad: "relay_subscribers.clash_json" },
  { table: "relay_subscribers", column: "amneziawg_config", aad: "relay_subscribers.amneziawg_config" },
  { table: "vpn_profile_mgmt_tunnels", column: "client_uuid", aad: "vpn_profile_mgmt_tunnels.client_uuid" },
  { table: "cdn_endpoints", column: "edge_token_hex", aad: "cdn_endpoints.edge_token_hex" },
  {
    table: "cdn_endpoints",
    column: "vlessenc_server_decryption",
    aad: "cdn_endpoints.vlessenc_server_decryption",
  },
];

function ensureSchemaMigrationsTable(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
}

function migrationAlreadyApplied(db: Database): boolean {
  ensureSchemaMigrationsTable(db);
  const row = db
    .query<{ name: string }, [string]>("SELECT name FROM schema_migrations WHERE name = ?")
    .get(MIGRATION_NAME);
  return Boolean(row);
}

export function ensureHashColumns(db: Database): void {
  const vpnCols = new Set(
    db.query<{ name: string }, []>("PRAGMA table_info(vpn_users)").all().map((r) => r.name),
  );
  if (!vpnCols.has("subscription_token_hash")) {
    db.run(`ALTER TABLE vpn_users ADD COLUMN subscription_token_hash TEXT`);
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_vpn_users_subscription_token_hash ON vpn_users(subscription_token_hash)`,
    );
  }
  const subCols = new Set(
    db.query<{ name: string }, []>("PRAGMA table_info(relay_subscribers)").all().map((r) => r.name),
  );
  if (!subCols.has("token_hash")) {
    db.run(`ALTER TABLE relay_subscribers ADD COLUMN token_hash TEXT`);
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_subscribers_token_hash ON relay_subscribers(token_hash)`,
    );
  }
}

function migrateSessionIdsToHash(db: Database): boolean {
  const rows = db.query<{ id: string }, []>("SELECT id FROM sessions").all();
  let changed = false;
  for (const row of rows) {
    if (row.id.startsWith("sha256:")) continue;
    const hashed = `sha256:${createHash("sha256").update(row.id, "utf8").digest("hex")}`;
    db.query("UPDATE sessions SET id = ? WHERE id = ?").run(hashed, row.id);
    changed = true;
  }
  return changed;
}

function encryptPlainColumnValue(
  fieldKey: Buffer,
  aad: string,
  plaintext: string,
): string {
  return encryptProtectedField(fieldKey, aad, plaintext);
}

function decryptStoredForVerify(fieldKey: Buffer, aad: string, stored: string): string {
  return decryptProtectedField(fieldKey, aad, stored);
}

function tableHasColumn(db: Database, table: string, column: string): boolean {
  const tableExists = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(table);
  if (!tableExists) return false;
  return db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .some((c) => c.name === column);
}

function sweepTableColumn(db: Database, spec: ColumnMigration): boolean {
  const { fieldKey, lookupKey } = requireFieldCodec(db);
  const rows = db
    .query<{ _sqlite_rowid: number; value: string | null }, []>(
      `SELECT rowid AS _sqlite_rowid, ${spec.column} AS value FROM ${spec.table}`,
    )
    .all();
  let changed = false;
  for (const row of rows) {
    if (row.value === null) continue;

    if (storedValueStillPlaintext(row.value)) {
      const plaintext = row.value;
      const encrypted = encryptPlainColumnValue(fieldKey, spec.aad, plaintext);
      decryptStoredForVerify(fieldKey, spec.aad, encrypted);
      db.query(`UPDATE ${spec.table} SET ${spec.column} = ? WHERE rowid = ?`).run(
        encrypted,
        row._sqlite_rowid,
      );
      changed = true;

      if (spec.table === "vpn_users" && spec.column === "subscription_token") {
        const hash = tokenLookupHash(lookupKey, plaintext);
        db.query(`UPDATE vpn_users SET subscription_token_hash = ? WHERE rowid = ?`).run(
          hash,
          row._sqlite_rowid,
        );
      }
      if (spec.table === "relay_subscribers" && spec.column === "token") {
        const hash = tokenLookupHash(lookupKey, plaintext);
        db.query(`UPDATE relay_subscribers SET token_hash = ? WHERE rowid = ?`).run(
          hash,
          row._sqlite_rowid,
        );
      }
      continue;
    }

    if (
      (spec.table === "vpn_users" && spec.column === "subscription_token") ||
      (spec.table === "relay_subscribers" && spec.column === "token")
    ) {
      const plaintext = decryptStoredForVerify(fieldKey, spec.aad, row.value);
      const hash = tokenLookupHash(lookupKey, plaintext);
      const hashCol =
        spec.table === "vpn_users" ? "subscription_token_hash" : "token_hash";
      const existing = db
        .query<{ h: string | null }, [number]>(
          `SELECT ${hashCol} AS h FROM ${spec.table} WHERE rowid = ?`,
        )
        .get(row._sqlite_rowid);
      if (!existing?.h || existing.h !== hash) {
        db.query(`UPDATE ${spec.table} SET ${hashCol} = ? WHERE rowid = ?`).run(
          hash,
          row._sqlite_rowid,
        );
        changed = true;
      }
    }
  }
  return changed;
}

function sweepAllProtectedColumns(db: Database): boolean {
  let changed = false;
  for (const spec of PROTECTED_COLUMNS) {
    if (!tableHasColumn(db, spec.table, spec.column)) continue;
    if (sweepTableColumn(db, spec)) {
      changed = true;
    }
  }
  return changed;
}

export function sweepPlaintextProtectedFields(db: Database): boolean {
  requireFieldCodec(db);
  ensureHashColumns(db);
  return sweepAllProtectedColumns(db);
}

function vacuumAndWalCheckpoint(db: Database): void {
  const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
  db.exec("VACUUM");
  if (journal?.journal_mode?.toLowerCase() === "wal") {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}

export function finalizeDatabaseSecrets(db: Database, masterKey: Uint8Array): void {
  attachFieldCodec(db, masterKey);
  db.exec("PRAGMA secure_delete = ON");
  ensureHashColumns(db);

  const alreadyApplied = migrationAlreadyApplied(db);
  let changed = false;

  if (!alreadyApplied) {
    const tx = db.transaction(() => {
      if (sweepAllProtectedColumns(db)) {
        changed = true;
      }
      if (migrateSessionIdsToHash(db)) {
        changed = true;
      }
      db.query("INSERT INTO schema_migrations (name) VALUES (?)").run(MIGRATION_NAME);
    });
    tx();
  } else {
    const tx = db.transaction(() => {
      if (sweepAllProtectedColumns(db)) {
        changed = true;
      }
      if (migrateSessionIdsToHash(db)) {
        changed = true;
      }
    });
    tx();
  }

  backfillVpnUsersFromRelaySubscribers(db);

  if (changed) {
    vacuumAndWalCheckpoint(db);
  }
}