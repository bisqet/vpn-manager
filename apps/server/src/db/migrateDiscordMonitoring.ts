import type { Database } from "bun:sqlite";

export function migrateDiscordMonitoringIfNeeded(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_monitoring (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      webhook_url_ciphertext BLOB,
      webhook_url_nonce BLOB,
      bot_token_ciphertext BLOB,
      bot_token_nonce BLOB,
      channel_id TEXT NOT NULL DEFAULT '',
      probe_interval_sec INTEGER NOT NULL DEFAULT 20,
      alert_threshold INTEGER NOT NULL DEFAULT 2,
      alert_cooldown_sec INTEGER NOT NULL DEFAULT 300,
      config_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}