import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import {
  backboneLinkKey,
  backboneNamespace,
  countChainsUsingBackboneLink,
  pairNamespace,
  resolveIsolatedPaths,
} from "./isolation";
import { allocatePortsForPair, portsOnProfile, releasePortsForPair } from "./portAllocator";
import { parseSsListeningPorts, reconcileBusyPorts } from "./portProbe";

function openDb(): Database {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}

function insertVpnProfile(db: Database, label: string, host: string, sshPort = 22): number {
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (?, ?, ?, 'root', X'', X'')`,
    [label, host, sshPort],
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

describe("multi-chain isolation PR1", () => {
  let db: Database;

  beforeEach(() => {
    db = openDb();
  });

  test("two pairs share entry → different exits: zero port overlap on entry", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.1");
    const exitA = insertVpnProfile(db, "exit-a", "198.51.100.2");
    const exitB = insertVpnProfile(db, "exit-b", "198.51.100.3");
    insertRelayPair(db, 1, entry, exitA);
    insertRelayPair(db, 2, entry, exitB);

    allocatePortsForPair(db, { pairId: 1, entryProfileId: entry, exitProfileId: exitA });
    allocatePortsForPair(db, { pairId: 2, entryProfileId: entry, exitProfileId: exitB });

    const entryPorts1 = portsOnProfile(db, entry);
    expect(entryPorts1.size).toBeGreaterThan(0);
    const overlap = [...portsOnProfile(db, entry)].filter((p) => {
      const rows = db
        .query<{ c: number }, [number, string]>(
          `SELECT COUNT(*) AS c FROM host_port_allocations WHERE vpn_profile_id = ? AND protocol || ':' || port = ?`,
        )
        .get(entry, p);
      return (rows?.c ?? 0) > 1;
    });
    expect(overlap).toEqual([]);
  });

  test("two pairs share entry → same exit with shareBackbone: shared backbone client ports distinct", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.10");
    const exit = insertVpnProfile(db, "exit", "198.51.100.11");
    insertRelayPair(db, 1, entry, exit);
    const decoyExit = insertVpnProfile(db, "decoy-exit", "198.51.100.12");
    insertRelayPair(db, 2, entry, decoyExit);

    const p1 = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: true,
    });
    const p2 = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: entry,
      exitProfileId: exit,
      shareBackbone: true,
    });

    expect(p1.exit.bb_tier1_reality?.port).toBe(p2.exit.bb_tier1_reality?.port);
    expect(p1.entry.hy2?.port).not.toBe(p2.entry.hy2?.port);

    releasePortsForPair(db, 1, {
      releaseSharedBackboneIfUnused: true,
      entryProfileId: entry,
      exitProfileId: exit,
    });
    const backboneLeft = db
      .query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM host_port_allocations WHERE backbone_link_key = ?`)
      .get(backboneLinkKey(entry, exit));
    expect(backboneLeft?.c ?? 0).toBeGreaterThan(0);

    db.run(`DELETE FROM relay_pairs WHERE id = 1`);
    releasePortsForPair(db, 2, {
      releaseSharedBackboneIfUnused: true,
      entryProfileId: entry,
      exitProfileId: exit,
    });
    const backboneGone = db
      .query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM host_port_allocations WHERE backbone_link_key = ?`)
      .get(backboneLinkKey(entry, exit));
    expect(backboneGone?.c).toBe(0);
  });

  test("two pairs share exit → different entries: zero overlap on exit", () => {
    const entryA = insertVpnProfile(db, "entry-a", "198.51.100.20");
    const entryB = insertVpnProfile(db, "entry-b", "198.51.100.21");
    const exit = insertVpnProfile(db, "exit", "198.51.100.22");
    insertRelayPair(db, 1, entryA, exit);
    insertRelayPair(db, 2, entryB, exit);

    allocatePortsForPair(db, { pairId: 1, entryProfileId: entryA, exitProfileId: exit });
    allocatePortsForPair(db, { pairId: 2, entryProfileId: entryB, exitProfileId: exit });

    const dup = db
      .query<{ protocol: string; port: number; c: number }, [number]>(
        `SELECT protocol, port, COUNT(*) AS c FROM host_port_allocations
         WHERE vpn_profile_id = ? GROUP BY protocol, port HAVING c > 1`,
      )
      .all(exit);
    expect(dup).toEqual([]);
  });

  test("dual-role host: no port, path, or unit overlap", () => {
    const hostA = insertVpnProfile(db, "dual", "198.51.100.30");
    const hostB = insertVpnProfile(db, "other", "198.51.100.31");
    insertRelayPair(db, 1, hostA, hostB);
    insertRelayPair(db, 2, hostB, hostA);

    allocatePortsForPair(db, { pairId: 1, entryProfileId: hostA, exitProfileId: hostB });
    allocatePortsForPair(db, { pairId: 2, entryProfileId: hostB, exitProfileId: hostA });

    const ports = portsOnProfile(db, hostA);
    const dup = db
      .query<{ c: number }, [number]>(
        `SELECT COUNT(*) AS c FROM (
           SELECT protocol, port FROM host_port_allocations WHERE vpn_profile_id = ?
           GROUP BY protocol, port HAVING COUNT(*) > 1
         )`,
      )
      .get(hostA);
    expect(dup?.c).toBe(0);
    expect(ports.size).toBeGreaterThan(0);

    const bb1 = backboneNamespace({
      pairId: 1,
      entryProfileId: hostA,
      exitProfileId: hostB,
      shareBackbone: true,
    });
    const bb2 = backboneNamespace({
      pairId: 2,
      entryProfileId: hostB,
      exitProfileId: hostA,
      shareBackbone: true,
    });
    const paths1 = resolveIsolatedPaths(1, "entry", bb1);
    const paths2 = resolveIsolatedPaths(2, "exit", bb2);
    expect(paths1.configDir).not.toBe(paths2.configDir);
    expect(paths1.systemd.entryRelay).not.toBe(paths2.systemd.exitRelay);
    expect(paths1.systemd.backbone).not.toBe(paths2.systemd.backbone);
  });

  test("parseSsListeningPorts handles ipv4 ipv6 wildcard and iface suffix", () => {
    const sample = `
LISTEN 0 128 0.0.0.0:443 0.0.0.0:*
LISTEN 0 128 127.0.0.1:10100 0.0.0.0:*
LISTEN 0 128 [::]:30000 [::]:*
LISTEN 0 128 [::1]:18081 [::]:*
LISTEN 0 128 10.0.0.1%eth0:443 0.0.0.0:*
UNCONN 0 0 0.0.0.0:30000 0.0.0.0:*
UNCONN 0 0 [::]:27500 [::]:*
`.trim();
    const ports = parseSsListeningPorts(sample);
    expect(ports.has("tcp:443")).toBe(true);
    expect(ports.has("tcp:10100")).toBe(true);
    expect(ports.has("tcp:30000")).toBe(true);
    expect(ports.has("tcp:18081")).toBe(true);
    expect(ports.has("udp:30000")).toBe(true);
    expect(ports.has("udp:27500")).toBe(true);
  });

  test("reconcileBusyPorts reassigns conflicts only", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.40");
    const exit = insertVpnProfile(db, "exit", "198.51.100.41");
    insertRelayPair(db, 3, entry, exit);
    const allocated = allocatePortsForPair(db, { pairId: 3, entryProfileId: entry, exitProfileId: exit });
    const hy2Port = allocated.entry.hy2!.port;
    const busy = new Set([`udp:${hy2Port}`]);
    const bbKey = backboneLinkKey(entry, exit);
    const bbNs = pairNamespace(3);
    const moves = reconcileBusyPorts(db, {
      pairId: 3,
      side: "entry",
      vpnProfileId: entry,
      backboneLinkKey: bbKey,
      backboneNamespace: bbNs,
      externallyBusy: busy,
    });
    expect(moves.length).toBe(1);
    expect(moves[0]?.purpose).toBe("hy2");
    expect(moves[0]?.oldPort).toBe(hy2Port);
    expect(moves[0]?.newPort).toBeGreaterThan(hy2Port);

    const again = allocatePortsForPair(db, { pairId: 3, entryProfileId: entry, exitProfileId: exit });
    expect(again.entry.hy2?.port).toBe(moves[0]?.newPort);
    expect(again.entry.hy2b?.port).toBe(allocated.entry.hy2b?.port);
  });

  test("protected ports including sshPort are never allocated", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.50", 2222);
    const exit = insertVpnProfile(db, "exit", "198.51.100.51", 4422);
    insertRelayPair(db, 4, entry, exit);
    allocatePortsForPair(db, { pairId: 4, entryProfileId: entry, exitProfileId: exit });
    const forbidden = new Set([22, 80, 443, 2053, 24443, 24444, 2222, 4422]);
    const rows = db
      .query<{ port: number }, [number]>(`SELECT port FROM host_port_allocations WHERE vpn_profile_id = ?`)
      .all(entry);
    for (const row of rows) {
      expect(forbidden.has(row.port)).toBe(false);
    }
  });

  test("allocatePortsForPair is idempotent", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.60");
    const exit = insertVpnProfile(db, "exit", "198.51.100.61");
    insertRelayPair(db, 5, entry, exit);
    const first = allocatePortsForPair(db, { pairId: 5, entryProfileId: entry, exitProfileId: exit });
    const second = allocatePortsForPair(db, { pairId: 5, entryProfileId: entry, exitProfileId: exit });
    expect(second.entry.hy2).toEqual(first.entry.hy2);
    expect(second.exit.bb_tier1_reality).toEqual(first.exit.bb_tier1_reality);
  });

  test("countChainsUsingBackboneLink excludes pair when requested", () => {
    const entry = insertVpnProfile(db, "e", "1.2.3.4");
    const exit = insertVpnProfile(db, "x", "1.2.3.5");
    insertRelayPair(db, 10, entry, exit);
    expect(countChainsUsingBackboneLink(db, entry, exit)).toBe(1);
    expect(countChainsUsingBackboneLink(db, entry, exit, 10)).toBe(0);
  });
});