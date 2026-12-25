import type { Database } from "bun:sqlite";

export function migrateChainEnabledRelayProfilesIfNeeded(db: Database): void {
  const columns = db
    .query<{ name: string }, []>("PRAGMA table_info(chains)")
    .all()
    .map((row) => row.name);
  if (!columns.includes("enabled_relay_profile_kinds")) {
    db.exec(`ALTER TABLE chains ADD COLUMN enabled_relay_profile_kinds TEXT;`);
  }
}