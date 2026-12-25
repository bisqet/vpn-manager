import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  loadChainEnabledRelayProfileKinds,
  resolveSelectedRelayProfileKinds,
  serializeChainEnabledRelayProfileKinds,
  validateStoredRelayProfileKindsInput,
} from "./chainEnabledRelayProfiles";
import { ALL_RELAY_PROFILE_KINDS } from "./relayProfileCatalog";

describe("chainEnabledRelayProfiles", () => {
  test("null stored selection defaults to full catalog", () => {
    const selected = resolveSelectedRelayProfileKinds(null);
    expect([...selected].sort()).toEqual([...ALL_RELAY_PROFILE_KINDS].sort());
  });

  test("serialize and load round-trip", () => {
    const db = new Database(":memory:");
    migrate(db);
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('c')").run().lastInsertRowid);
    const kinds = ["hysteria2", "tuic"] as const;
    db.query("UPDATE chains SET enabled_relay_profile_kinds = ? WHERE id = ?").run(
      serializeChainEnabledRelayProfileKinds([...kinds]),
      chainId,
    );
    expect(loadChainEnabledRelayProfileKinds(db, chainId)).toEqual([...kinds]);
  });

  test("validate rejects empty arrays", () => {
    const res = validateStoredRelayProfileKindsInput([]);
    expect(res.ok).toBe(false);
  });
});