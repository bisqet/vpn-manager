import type { Database } from "bun:sqlite";
import { lookupCountryCodeForHost } from "./geoipCountry";
import {
  networkEnvironmentAfterCountryDetect,
  type NetworkEnvironment,
} from "./networkEnvironment";

export async function detectAndPersistProfileCountry(
  db: Database,
  profileId: number,
  host: string,
): Promise<string | null> {
  const country = await lookupCountryCodeForHost(host);
  if (country) {
    db.query(`UPDATE vpn_profiles SET country_code = ?, updated_at = datetime('now') WHERE id = ?`).run(
      country,
      profileId,
    );
    applyAutoNetworkEnvironment(db, profileId);
  }
  return country;
}

export function applyAutoNetworkEnvironment(db: Database, profileId: number): void {
  const row = db
    .query<{ network_environment: string; network_environment_user_set: number; country_code: string | null }, [number]>(
      `SELECT network_environment, network_environment_user_set, country_code FROM vpn_profiles WHERE id = ?`,
    )
    .get(profileId);
  if (!row) return;
  const current = row.network_environment as NetworkEnvironment;
  const next = networkEnvironmentAfterCountryDetect({
    current: current === "free" || current === "censored" || current === "auto" ? current : "auto",
    userLocked: Boolean(row.network_environment_user_set),
    countryCode: row.country_code,
  });
  if (next !== current) {
    db.query(
      `UPDATE vpn_profiles SET network_environment = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(next, profileId);
  }
}

export function initialNetworkEnvironmentOnCreate(
  explicit: NetworkEnvironment | undefined,
  countryCode: string | null,
): { env: NetworkEnvironment; userSet: number } {
  if (explicit != null) {
    return { env: explicit, userSet: 1 };
  }
  return {
    env: networkEnvironmentAfterCountryDetect({
      current: "auto",
      userLocked: false,
      countryCode,
    }),
    userSet: 0,
  };
}