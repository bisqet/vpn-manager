import type { Database } from "bun:sqlite";
import { CENSORED_COUNTRY_CODES } from "../vpn/censoredCountries";

type TableInfoRow = { name: string };

function vpnProfilesColumns(db: Database): Set<string> {
  const rows = db.query<TableInfoRow, []>("PRAGMA table_info(vpn_profiles)").all();
  return new Set(rows.map((r) => r.name));
}

export function migrateVpnProfileNetworkEnvironmentIfNeeded(db: Database): void {
  const cols = vpnProfilesColumns(db);
  if (!cols.has("network_environment")) {
    db.exec(`
      ALTER TABLE vpn_profiles ADD COLUMN network_environment TEXT NOT NULL DEFAULT 'auto'
        CHECK(network_environment IN ('auto','free','censored'));
    `);
  }
  if (!cols.has("country_code")) {
    db.exec(`ALTER TABLE vpn_profiles ADD COLUMN country_code TEXT;`);
  }
  if (!cols.has("network_environment_user_set")) {
    db.exec(
      `ALTER TABLE vpn_profiles ADD COLUMN network_environment_user_set INTEGER NOT NULL DEFAULT 0 CHECK(network_environment_user_set IN (0, 1));`,
    );
  }

  const censoredList = [...CENSORED_COUNTRY_CODES].map((c) => `'${c}'`).join(", ");
  db.exec(`
    UPDATE vpn_profiles
       SET network_environment = 'censored'
     WHERE network_environment = 'auto'
       AND network_environment_user_set = 0
       AND country_code IS NOT NULL
       AND UPPER(TRIM(country_code)) IN (${censoredList});
  `);
}