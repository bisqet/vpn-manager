import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { allocatePortsForPair, getPurposeSpec } from "./portAllocator";

describe("portAllocator backfill", () => {
  test("backfills selfsteal_caddy without changing existing client ports", () => {
    const db = new Database(":memory:");
    migrate(db);
    const entry = 1;
    const exit = 2;
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, 'e', '127.0.0.1', 22, 'root', X'', X'')`,
      [entry],
    );
    db.run(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (?, 'x', '127.0.0.2', 22, 'root', X'', X'')`,
      [exit],
    );
    db.run(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
       VALUES (7, 'backfill-test', ?, ?, '{}')`,
      [entry, exit],
    );

    const pairId = 7;
    const specsBeforeCaddy = ["hy2", "hy2b", "h3", "awg", "tuic", "xreality", "vision", "selfsteal", "subs"] as const;
    const insert = db.prepare(
      `INSERT INTO host_port_allocations
        (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
    );
    const portsBefore: Record<string, number> = {};
    for (const purpose of specsBeforeCaddy) {
      for (const side of ["entry", "exit"] as const) {
        const spec = getPurposeSpec(purpose)!;
        const port = 40_000 + Object.keys(portsBefore).length;
        insert.run(
          side === "entry" ? entry : exit,
          pairId,
          side,
          spec.protocol,
          spec.bindScope,
          port,
          purpose,
        );
        portsBefore[`${side}:${purpose}`] = port;
      }
    }

    const allocated = allocatePortsForPair(db, {
      pairId,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });

    for (const [key, port] of Object.entries(portsBefore)) {
      const [side, purpose] = key.split(":") as ["entry" | "exit", string];
      expect(allocated[side][purpose]?.port).toBe(port);
    }
    expect(allocated.exit.selfsteal_caddy?.port).toBeGreaterThan(0);
    expect(allocated.exit.selfsteal_caddy?.bindScope).toBe("loopback");
  });
});