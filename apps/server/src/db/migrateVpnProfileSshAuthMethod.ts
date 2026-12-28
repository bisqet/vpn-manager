import type { Database } from "bun:sqlite";

type TableInfoRow = { name: string };

function vpnProfilesColumns(db: Database): Set<string> {
  const rows = db.query<TableInfoRow, []>("PRAGMA table_info(vpn_profiles)").all();
  return new Set(rows.map((r) => r.name));
}

export function migrateVpnProfileSshAuthMethodIfNeeded(db: Database): void {
  const cols = vpnProfilesColumns(db);
  if (!cols.has("ssh_auth_method")) {
    db.exec(`
      ALTER TABLE vpn_profiles ADD COLUMN ssh_auth_method TEXT NOT NULL DEFAULT 'password'
        CHECK(ssh_auth_method IN ('password', 'key'));
    `);
  }
}
