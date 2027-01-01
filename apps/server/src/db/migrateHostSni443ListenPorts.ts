import type { Database } from "bun:sqlite";

export function migrateHostSni443ListenPortsIfNeeded(db: Database): void {
  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(host_sni_allocations)")
    .all()
    .map((c) => c.name);
  if (!cols.includes("entry_stream_port")) {
    db.exec(`ALTER TABLE host_sni_allocations ADD COLUMN entry_stream_port INTEGER`);
  }
  if (!cols.includes("exit_listen_port")) {
    db.exec(`ALTER TABLE host_sni_allocations ADD COLUMN exit_listen_port INTEGER`);
  }
}