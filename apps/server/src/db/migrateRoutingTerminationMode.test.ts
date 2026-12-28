import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./migrate";

describe("migrateRoutingTerminationMode", () => {
  test("adds termination_mode column with exit_only default", () => {
    const db = new Database(":memory:");
    migrate(db);
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(routing_profiles)").all();
    expect(cols.some((c) => c.name === "termination_mode")).toBe(true);
    const vpnProfileId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('a', 'a.test', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array([1]), new Uint8Array([2])).lastInsertRowid,
    );
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('c')").run().lastInsertRowid);
    const hopId = Number(
      db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(chainId, vpnProfileId)
        .lastInsertRowid,
    );
    db.query("INSERT INTO routing_profiles (name, chain_hop_id, default_action) VALUES (?, ?, ?)").run(
      "p",
      hopId,
      "use_chain",
    );
    expect(
      db.query<{ termination_mode: string }, []>("SELECT termination_mode FROM routing_profiles").get(),
    ).toEqual({ termination_mode: "exit_only" });
  });
});