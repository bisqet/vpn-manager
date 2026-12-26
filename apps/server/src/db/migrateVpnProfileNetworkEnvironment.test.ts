import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./migrate";
import { migrateVpnProfileNetworkEnvironmentIfNeeded } from "./migrateVpnProfileNetworkEnvironment";

describe("migrateVpnProfileNetworkEnvironment", () => {
  test("backfills RU profiles to censored", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.query(
      `INSERT INTO vpn_profiles (
        label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce,
        panel_hostname, country_code, network_environment, network_environment_user_set
      ) VALUES ('ru', '1.2.3.4', 22, 'root', x'00', x'00', 'h', 'RU', 'auto', 0)`,
    ).run();
    migrateVpnProfileNetworkEnvironmentIfNeeded(db);
    const row = db
      .query<{ network_environment: string }, []>(`SELECT network_environment FROM vpn_profiles`)
      .get();
    expect(row?.network_environment).toBe("censored");
  });
});