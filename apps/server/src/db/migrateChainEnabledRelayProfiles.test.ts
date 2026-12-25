import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./migrate";
import { migrateChainEnabledRelayProfilesIfNeeded } from "./migrateChainEnabledRelayProfiles";

describe("migrateChainEnabledRelayProfilesIfNeeded", () => {
  test("adds enabled_relay_profile_kinds column to chains", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);

    const before = db
      .query<{ name: string }, []>("PRAGMA table_info(chains)")
      .all()
      .map((r) => r.name);
    expect(before).toContain("enabled_relay_profile_kinds");

    migrateChainEnabledRelayProfilesIfNeeded(db);
    const after = db
      .query<{ name: string }, []>("PRAGMA table_info(chains)")
      .all()
      .map((r) => r.name);
    expect(after).toContain("enabled_relay_profile_kinds");
  });
});