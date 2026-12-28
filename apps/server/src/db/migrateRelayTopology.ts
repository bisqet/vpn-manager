import { backfillChainsForRelayPairs } from "../relay/chainLink";
import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function relaySubscriberColumnNames(db: Database): Set<string> {
  return new Set(db.query<TableInfoRow, []>("PRAGMA table_info(relay_subscribers)").all().map((r) => r.name));
}

function relayPairColumnNames(db: Database): Set<string> {
  return new Set(db.query<TableInfoRow, []>("PRAGMA table_info(relay_pairs)").all().map((r) => r.name));
}

export function migrateRelayTopologyIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS relay_pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  entry_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE RESTRICT,
  exit_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE RESTRICT,
  config_json TEXT NOT NULL,
  secrets_ciphertext BLOB,
  secrets_nonce BLOB,
  apply_status TEXT NOT NULL DEFAULT 'draft' CHECK (apply_status IN ('draft','applying','applied','degraded','tearing_down','removed','error')),
  backbone_active TEXT CHECK (backbone_active IN ('v4','v6')),
  health_json TEXT,
  last_apply_error TEXT,
  last_apply_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (entry_profile_id, exit_profile_id)
);

CREATE TABLE IF NOT EXISTS relay_subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  relay_pair_id INTEGER NOT NULL REFERENCES relay_pairs(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  links_b64_lines TEXT NOT NULL DEFAULT '',
  xray_json TEXT NOT NULL DEFAULT '{}',
  singbox_json TEXT NOT NULL DEFAULT '{}',
  clash_json TEXT,
  amneziawg_config TEXT,
  traffic_upload INTEGER NOT NULL DEFAULT 0,
  traffic_download INTEGER NOT NULL DEFAULT 0,
  traffic_total INTEGER NOT NULL DEFAULT 0,
  traffic_expire INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS relay_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  relay_pair_id INTEGER NOT NULL REFERENCES relay_pairs(id) ON DELETE CASCADE,
  stamp TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('entry', 'exit')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (relay_pair_id, stamp, side)
);
`);
  const subCols = relaySubscriberColumnNames(db);
  if (!subCols.has("disabled")) {
    db.exec(`ALTER TABLE relay_subscribers ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;`);
  }
  const pairCols = relayPairColumnNames(db);
  if (!pairCols.has("last_apply_checked_at")) {
    db.exec(`ALTER TABLE relay_pairs ADD COLUMN last_apply_checked_at TEXT;`);
  }
  if (!pairCols.has("stopped_at")) {
    db.exec(`ALTER TABLE relay_pairs ADD COLUMN stopped_at TEXT;`);
  }
  if (!pairCols.has("stopped_units_json")) {
    db.exec(`ALTER TABLE relay_pairs ADD COLUMN stopped_units_json TEXT;`);
  }
  db.exec(`
UPDATE relay_pairs
SET apply_status = 'error',
    last_apply_error = COALESCE(last_apply_error, 'interrupted while applying')
WHERE apply_status = 'applying';
`);
  backfillChainsForRelayPairs(db);
}