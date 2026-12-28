import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  allocatePortsForPair,
  PUBLIC_PORT_MAX,
  PUBLIC_PORT_MIN,
  isLoopbackReservedPublicPort,
  rotatePublicPortsForPair,
} from "./portAllocator";

function openDb(): Database {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}

function insertVpnProfile(db: Database, label: string, host: string): number {
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (?, ?, 22, 'root', X'', X'')`,
    [label, host],
  );
  const row = db.query<{ id: number }, []>(`SELECT last_insert_rowid() AS id`).get();
  return row!.id;
}

function insertRelayPair(db: Database, id: number, entryId: number, exitId: number): void {
  db.run(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
     VALUES (?, ?, ?, ?, '{}')`,
    [id, `pair-${id}`, entryId, exitId],
  );
}

const LEGACY_FINGERPRINT_PORTS = new Set([
  23_800, 23_900, 24_300, 24_800, 25_800, 27_000, 27_500, 28_500, 30_000, 31_000, 32_000, 33_000, 34_000, 35_000,
  36_000, 37_000, 38_000,
]);

function publicPortsFromAllocated(
  allocated: ReturnType<typeof allocatePortsForPair>,
): number[] {
  const ports: number[] = [];
  for (const side of ["entry", "exit"] as const) {
    for (const ref of Object.values(allocated[side])) {
      if (ref?.bindScope === "public") ports.push(ref.port);
    }
  }
  return ports;
}

describe("random public port allocation", () => {
  test("public client and backbone ports land in 12k-59k and avoid loopback bands", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "198.51.100.1");
    const exit = insertVpnProfile(db, "exit", "198.51.100.2");
    insertRelayPair(db, 1, entry, exit);
    const allocated = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });

    const publicPorts = publicPortsFromAllocated(allocated);
    for (const port of publicPorts) {
      expect(port).toBeGreaterThanOrEqual(PUBLIC_PORT_MIN);
      expect(port).toBeLessThanOrEqual(PUBLIC_PORT_MAX);
      expect(isLoopbackReservedPublicPort(port)).toBe(false);
    }
    expect(publicPorts.length).toBeGreaterThan(0);
    const allLegacy = publicPorts.every((p) => LEGACY_FINGERPRINT_PORTS.has(p));
    expect(allLegacy).toBe(false);
  });

  test("loopback purposes still use deterministic base ranges", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "198.51.100.3");
    const exit = insertVpnProfile(db, "exit", "198.51.100.4");
    insertRelayPair(db, 2, entry, exit);
    const allocated = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: entry,
      exitProfileId: exit,
    });
    expect(allocated.entry.subs?.port).toBe(18_400);
    expect(allocated.exit.selfsteal_caddy?.port).toBe(39_000);
    expect(allocated.exit.bb_tier2_xhttp_internal?.port).toBe(26_800);
  });

  test("two fresh pair allocations use different public entry hy2 ports", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "198.51.100.5");
    const exitA = insertVpnProfile(db, "exit-a", "198.51.100.6");
    const exitB = insertVpnProfile(db, "exit-b", "198.51.100.7");
    insertRelayPair(db, 10, entry, exitA);
    insertRelayPair(db, 11, entry, exitB);
    const a = allocatePortsForPair(db, { pairId: 10, entryProfileId: entry, exitProfileId: exitA });
    const b = allocatePortsForPair(db, { pairId: 11, entryProfileId: entry, exitProfileId: exitB });
    expect(a.entry.hy2?.port).not.toBe(b.entry.hy2?.port);
  });

  test("allocatePortsForPair is idempotent for the same pair", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "198.51.100.8");
    const exit = insertVpnProfile(db, "exit", "198.51.100.9");
    insertRelayPair(db, 12, entry, exit);
    const first = allocatePortsForPair(db, { pairId: 12, entryProfileId: entry, exitProfileId: exit });
    const second = allocatePortsForPair(db, { pairId: 12, entryProfileId: entry, exitProfileId: exit });
    expect(second).toEqual(first);
  });

  test("rotatePublicPortsForPair changes public ports and preserves loopback", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "198.51.100.10");
    const exit = insertVpnProfile(db, "exit", "198.51.100.11");
    insertRelayPair(db, 20, entry, exit);
    const before = allocatePortsForPair(db, {
      pairId: 20,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });
    const subsBefore = before.entry.subs?.port;
    const caddyBefore = before.exit.selfsteal_caddy?.port;
    const hy2Before = before.entry.hy2?.port;

    const after = rotatePublicPortsForPair(db, {
      pairId: 20,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: false,
    });

    expect(after.entry.subs?.port).toBe(subsBefore);
    expect(after.exit.selfsteal_caddy?.port).toBe(caddyBefore);
    expect(after.entry.hy2?.port).not.toBe(hy2Before);
    expect(after.entry.hy2?.port).toBeGreaterThanOrEqual(PUBLIC_PORT_MIN);
    expect(after.entry.hy2?.port).toBeLessThanOrEqual(PUBLIC_PORT_MAX);
  });
});