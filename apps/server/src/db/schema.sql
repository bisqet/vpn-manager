PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vpn_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  host TEXT NOT NULL,
  ssh_port INTEGER NOT NULL,
  ssh_user TEXT NOT NULL,
  ssh_password_ciphertext BLOB NOT NULL,
  ssh_password_nonce BLOB NOT NULL,
  ssh_auth_method TEXT NOT NULL DEFAULT 'password' CHECK(ssh_auth_method IN ('password', 'key')),
  operational_status TEXT NOT NULL DEFAULT 'pending' CHECK (operational_status IN ('pending','working')),
  panel_hostname TEXT NOT NULL DEFAULT '',
  xui_secrets_ciphertext BLOB,
  xui_secrets_nonce BLOB,
  xui_web_base_path TEXT,
  xui_panel_port INTEGER,
  panel_reachability TEXT NOT NULL DEFAULT 'unknown' CHECK(panel_reachability IN ('unknown','checking','reachable','unreachable')),
  panel_reachability_detail TEXT,
  panel_reachability_checked_at TEXT,
  server_status TEXT NOT NULL DEFAULT 'unknown' CHECK(server_status IN ('unknown','checking','online','unreachable')),
  server_latency_ms INTEGER,
  server_status_error TEXT,
  server_status_checked_at TEXT,
  network_environment TEXT NOT NULL DEFAULT 'auto' CHECK(network_environment IN ('auto','free','censored')),
  country_code TEXT,
  network_environment_user_set INTEGER NOT NULL DEFAULT 0 CHECK(network_environment_user_set IN (0, 1)),
  last_setup_error TEXT,
  last_setup_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled_relay_profile_kinds TEXT
);

CREATE TABLE IF NOT EXISTS chain_hops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  vpn_profile_id INTEGER NOT NULL REFERENCES vpn_profiles(id) ON DELETE RESTRICT,
  UNIQUE (chain_id, position),
  UNIQUE (chain_id, vpn_profile_id)
);

CREATE TABLE IF NOT EXISTS routing_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  chain_hop_id INTEGER NOT NULL UNIQUE REFERENCES chain_hops(id) ON DELETE CASCADE,
  default_action TEXT NOT NULL CHECK (default_action IN ('use_chain','direct','block')),
  termination_mode TEXT NOT NULL DEFAULT 'exit_only' CHECK (termination_mode IN ('exit_only', 'early_terminate'))
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  routing_profile_id INTEGER NOT NULL REFERENCES routing_profiles(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  match_kind TEXT NOT NULL CHECK (match_kind IN ('domain','cidr')),
  match_value TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('direct','use_chain','block')),
  UNIQUE (routing_profile_id, position)
);

CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  acme_email TEXT NOT NULL DEFAULT '',
  vpn_ssh_enabled INTEGER NOT NULL DEFAULT 0 CHECK (vpn_ssh_enabled IN (0, 1)),
  ssh_known_hosts_file TEXT,
  web_base_path TEXT NOT NULL DEFAULT '',
  ip_allowlist TEXT NOT NULL DEFAULT '',
  totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
  totp_secret_ciphertext BLOB,
  totp_secret_nonce BLOB,
  totp_pending_ciphertext BLOB,
  totp_pending_nonce BLOB,
  subscription_base_url TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  username TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  reason TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
