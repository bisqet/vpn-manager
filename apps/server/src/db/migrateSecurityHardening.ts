import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function appSettingsColumnNames(db: Database): Set<string> {
  return new Set(db.query<TableInfoRow, []>("PRAGMA table_info(app_settings)").all().map((r) => r.name));
}

export function migrateSecurityHardeningIfNeeded(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS login_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  username TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  reason TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_audit_created ON login_audit_log(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_login_audit_ip_fail ON login_audit_log(ip, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_login_audit_user_fail ON login_audit_log(username, created_at_ms);
`);

  const cols = appSettingsColumnNames(db);
  if (!cols.has("web_base_path")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN web_base_path TEXT NOT NULL DEFAULT ''`);
  }
  if (!cols.has("ip_allowlist")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN ip_allowlist TEXT NOT NULL DEFAULT ''`);
  }
  if (!cols.has("totp_enabled")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1))`);
  }
  if (!cols.has("totp_secret_ciphertext")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN totp_secret_ciphertext BLOB`);
  }
  if (!cols.has("totp_secret_nonce")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN totp_secret_nonce BLOB`);
  }
  if (!cols.has("totp_pending_ciphertext")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN totp_pending_ciphertext BLOB`);
  }
  if (!cols.has("totp_pending_nonce")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN totp_pending_nonce BLOB`);
  }
  if (!cols.has("subscription_base_url")) {
    db.run(`ALTER TABLE app_settings ADD COLUMN subscription_base_url TEXT NOT NULL DEFAULT ''`);
  }
}