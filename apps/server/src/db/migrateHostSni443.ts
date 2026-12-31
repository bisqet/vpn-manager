import type { Database } from "bun:sqlite";

export function migrateHostSni443IfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS host_sni_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vpn_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE CASCADE,
  relay_pair_id INTEGER NOT NULL REFERENCES relay_pairs(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  sni TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (vpn_profile_id, sni),
  UNIQUE (relay_pair_id, purpose)
);

CREATE TABLE IF NOT EXISTS host_sni443_front (
  vpn_profile_id INTEGER PRIMARY KEY REFERENCES vpn_profiles(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  https_backend_port INTEGER NOT NULL DEFAULT 10443,
  installed_at TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS sni443_dest_probe_cache (
  sni TEXT PRIMARY KEY,
  ok INTEGER NOT NULL,
  checked_at TEXT NOT NULL
);
`);
}