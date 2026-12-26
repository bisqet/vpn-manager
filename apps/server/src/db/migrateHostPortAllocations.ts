import type { Database } from "bun:sqlite";

export function migrateHostPortAllocationsIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS host_port_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vpn_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE CASCADE,
  relay_pair_id INTEGER REFERENCES relay_pairs(id) ON DELETE CASCADE,
  backbone_link_key TEXT,
  side TEXT NOT NULL CHECK (side IN ('entry', 'exit')),
  protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp')),
  bind_scope TEXT NOT NULL CHECK (bind_scope IN ('public', 'loopback')),
  port INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (vpn_profile_id, protocol, port)
);

CREATE INDEX IF NOT EXISTS idx_host_port_allocations_pair ON host_port_allocations(relay_pair_id);
CREATE INDEX IF NOT EXISTS idx_host_port_allocations_link ON host_port_allocations(backbone_link_key);
`);
}