import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function columnNames(db: Database, table: string): Set<string> {
  return new Set(db.query<TableInfoRow, []>(`PRAGMA table_info(${table})`).all().map((r) => r.name));
}

function ensureOnChainMetricColumns(db: Database): void {
  const profileCols = columnNames(db, "relay_distributed_profile_metrics");
  if (!profileCols.has("hourly_on_chain_json")) {
    db.exec(
      `ALTER TABLE relay_distributed_profile_metrics ADD COLUMN hourly_on_chain_json TEXT NOT NULL DEFAULT '[]';`,
    );
  }
  if (!profileCols.has("on_chain_error_json")) {
    db.exec(
      `ALTER TABLE relay_distributed_profile_metrics ADD COLUMN on_chain_error_json TEXT NOT NULL DEFAULT '{}';`,
    );
  }
  if (!profileCols.has("on_chain_requests_total")) {
    db.exec(
      `ALTER TABLE relay_distributed_profile_metrics ADD COLUMN on_chain_requests_total INTEGER NOT NULL DEFAULT 0;`,
    );
  }
  if (!profileCols.has("on_chain_failures_total")) {
    db.exec(
      `ALTER TABLE relay_distributed_profile_metrics ADD COLUMN on_chain_failures_total INTEGER NOT NULL DEFAULT 0;`,
    );
  }

  const segCols = columnNames(db, "chain_segment_tunnel_metrics");
  if (!segCols.has("hourly_on_chain_json")) {
    db.exec(`ALTER TABLE chain_segment_tunnel_metrics ADD COLUMN hourly_on_chain_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!segCols.has("on_chain_error_json")) {
    db.exec(`ALTER TABLE chain_segment_tunnel_metrics ADD COLUMN on_chain_error_json TEXT NOT NULL DEFAULT '{}';`);
  }
  if (!segCols.has("on_chain_requests_total")) {
    db.exec(
      `ALTER TABLE chain_segment_tunnel_metrics ADD COLUMN on_chain_requests_total INTEGER NOT NULL DEFAULT 0;`,
    );
  }
  if (!segCols.has("on_chain_failures_total")) {
    db.exec(
      `ALTER TABLE chain_segment_tunnel_metrics ADD COLUMN on_chain_failures_total INTEGER NOT NULL DEFAULT 0;`,
    );
  }
}

export function migrateObservabilityIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS relay_distributed_profile_metrics (
  relay_pair_id INTEGER NOT NULL REFERENCES relay_pairs(id) ON DELETE CASCADE,
  profile_kind TEXT NOT NULL,
  upload_bytes_total INTEGER NOT NULL DEFAULT 0,
  download_bytes_total INTEGER NOT NULL DEFAULT 0,
  hourly_traffic_json TEXT NOT NULL DEFAULT '[]',
  probe_samples_json TEXT NOT NULL DEFAULT '[]',
  last_probe_at TEXT,
  last_error TEXT,
  last_error_at TEXT,
  last_latency_ms INTEGER,
  stats_reset_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (relay_pair_id, profile_kind)
);

CREATE TABLE IF NOT EXISTS chain_segment_tunnel_metrics (
  chain_id INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL,
  from_hop_position INTEGER NOT NULL,
  to_hop_position INTEGER NOT NULL,
  from_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE CASCADE,
  to_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE CASCADE,
  probe_port INTEGER NOT NULL DEFAULT 443,
  probe_samples_json TEXT NOT NULL DEFAULT '[]',
  last_probe_at TEXT,
  last_latency_ms INTEGER,
  last_error TEXT,
  last_error_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (chain_id, segment_index)
);

CREATE INDEX IF NOT EXISTS idx_chain_segment_metrics_chain
  ON chain_segment_tunnel_metrics(chain_id);

CREATE TABLE IF NOT EXISTS observability_log_cursors (
  source_key TEXT PRIMARY KEY,
  journal_state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
  ensureOnChainMetricColumns(db);
}