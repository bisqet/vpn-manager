import type { Database } from "bun:sqlite";

export function migrateCdnEndpointsIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS cdn_endpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('yandex-cdn', 'vk-cdn', 'custom')),
  origin_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE RESTRICT,
  delivery_domain TEXT NOT NULL,
  cdn_cname_target TEXT,
  xhttp_path TEXT NOT NULL,
  vlessenc_enabled INTEGER NOT NULL DEFAULT 1,
  vlessenc_server_decryption TEXT NOT NULL DEFAULT '',
  vlessenc_client_encryption TEXT NOT NULL DEFAULT '',
  origin_lockdown TEXT NOT NULL DEFAULT 'prep' CHECK (origin_lockdown IN ('prep', 'enforced')),
  quota_guard_enabled INTEGER NOT NULL DEFAULT 1,
  monthly_quota_gb REAL NOT NULL DEFAULT 1000,
  listen_port INTEGER NOT NULL,
  service_name TEXT NOT NULL,
  nginx_conf_name TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '["client-bypass","backbone-tier6"]',
  edge_token_hex TEXT NOT NULL,
  notes TEXT,
  last_test_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cdn_endpoints_origin ON cdn_endpoints(origin_profile_id);
CREATE INDEX IF NOT EXISTS idx_cdn_endpoints_delivery ON cdn_endpoints(delivery_domain);
`);
}