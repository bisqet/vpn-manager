import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { allocatePortsForPair } from "./portAllocator";

function seedProfiles(db: Database): { entry: number; exit: number } {
  const ins = db.query<{ id: number }, [string, string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', ?) RETURNING id`,
  );
  const entry = ins.get("e", "10.0.0.1", "10.0.0.1")!.id;
  const exit = ins.get("x", "10.0.0.2", "10.0.0.2")!.id;
  return { entry, exit };
}

describe("allocatePortsForPair effective mode", () => {
  test("free mode allocates censored backbone purposes for isolated layout", () => {
    const db = new Database(":memory:");
    migrate(db);
    const { entry, exit } = seedProfiles(db);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'test', ?, ?, '{}', x'00', x'00')`,
    ).run(entry, exit);
    const alloc = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      effectiveBackboneMode: "free",
    });
    expect(alloc.exit.bb_tier1_reality).toBeDefined();
    expect(alloc.exit.bb_free1_ss2022).toBeDefined();
    expect(alloc.entry.bb_xray_api_in).toBeDefined();
    expect(alloc.entry.bb_tier5_portal_in).toBeDefined();
  });
});