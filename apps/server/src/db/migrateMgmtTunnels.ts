import type { Database } from "bun:sqlite";

export function migrateMgmtTunnelsIfNeeded(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mgmt_tunnel_panel_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      panel_host TEXT NOT NULL DEFAULT '',
      reality_port INTEGER NOT NULL DEFAULT 24443,
      reality_sni TEXT NOT NULL DEFAULT 'www.microsoft.com',
      reality_short_id TEXT NOT NULL,
      reality_public_key TEXT NOT NULL,
      reality_private_key_ciphertext BLOB NOT NULL,
      reality_private_key_nonce BLOB NOT NULL,
      cdn_origin_port INTEGER NOT NULL DEFAULT 24444,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vpn_profile_mgmt_tunnels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL UNIQUE REFERENCES vpn_profiles(id) ON DELETE CASCADE,
      mode TEXT NOT NULL DEFAULT 'none' CHECK (mode IN ('none', 'vless-reality', 'cdn-ws')),
      enabled INTEGER NOT NULL DEFAULT 0,
      local_port INTEGER NOT NULL UNIQUE,
      client_uuid TEXT NOT NULL,
      reverse_domain TEXT NOT NULL UNIQUE,
      panel_host TEXT,
      reality_port INTEGER,
      reality_sni TEXT,
      cdn_domain TEXT,
      cdn_path TEXT,
      cdn_origin_port INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS mgmt_tunnel_bootstrap_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at_ms INTEGER NOT NULL,
      used_at_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_mgmt_tunnel_tokens_profile
      ON mgmt_tunnel_bootstrap_tokens(profile_id);
  `);
}
