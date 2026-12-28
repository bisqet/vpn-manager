import { describe, expect, test, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { allocatePortsForPair, getProtectedPortsForProfile } from "./portAllocator";
import { backboneLinkKey, pairNamespace } from "./isolation";
import {
  buildExternallyBusyFromSs,
  buildOwnedForeignListenersMap,
  findFinalAllocationCollisions,
  formatPortCollisionError,
  parseSsListeningPorts,
  parseSsListeningSockets,
  reconcileBusyPorts,
} from "./portProbe";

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

describe("parseSsListeningSockets / parseSsListeningPorts", () => {
  test("6+ column output with Netid (real ss -H -tuln)", () => {
    const sample = `
tcp   LISTEN 0      128          0.0.0.0:443        0.0.0.0:*
tcp   LISTEN 0      128             [::]:2053           [::]:*
tcp   LISTEN 0      128        127.0.0.1:10100      0.0.0.0:*
tcp   LISTEN 0      128             [::1]:18081           [::]:*
tcp   LISTEN 0      128                *:8443               *:*
tcp   LISTEN 0      128       10.0.0.1%eth0:443        0.0.0.0:*
udp   UNCONN 0      0            0.0.0.0:53         0.0.0.0:*
udp   UNCONN 0      0               [::]:27500           [::]:*
udp   UNCONN 0      0      [fe80::1%eth0]:546             [::]:*
`.trim();

    const ports = parseSsListeningPorts(sample);
    expect(ports.has("tcp:443")).toBe(true);
    expect(ports.has("tcp:2053")).toBe(true);
    expect(ports.has("tcp:10100")).toBe(true);
    expect(ports.has("tcp:18081")).toBe(true);
    expect(ports.has("tcp:8443")).toBe(true);
    expect(ports.has("udp:53")).toBe(true);
    expect(ports.has("udp:27500")).toBe(true);
    expect(ports.has("udp:546")).toBe(true);
  });

  test("6+ column with process info (ss -H -tulnp)", () => {
    const sample =
      `tcp LISTEN 0 511 0.0.0.0:2053 0.0.0.0:* users:(("nginx",pid=1234,fd=6),("nginx",pid=1235,fd=6))`;
    const sockets = parseSsListeningSockets(sample);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.port).toBe(2053);
    expect(sockets[0]?.protocol).toBe("tcp");
    expect(sockets[0]?.processNames).toEqual(["nginx", "nginx"]);
    expect(sockets[0]?.pids).toEqual([1234, 1235]);
  });

  test("5-column legacy format without Netid", () => {
    const sample = `
LISTEN 0 128 0.0.0.0:443 0.0.0.0:*
LISTEN 0 128 [::]:30000 [::]:*
UNCONN 0 0 0.0.0.0:30000 0.0.0.0:*
`.trim();
    const ports = parseSsListeningPorts(sample);
    expect(ports.has("tcp:443")).toBe(true);
    expect(ports.has("tcp:30000")).toBe(true);
    expect(ports.has("udp:30000")).toBe(true);
  });

  test("IPv4 and IPv6 same port collapse to one key", () => {
    const sample = `
tcp LISTEN 0 128 0.0.0.0:30001 0.0.0.0:*
tcp LISTEN 0 128 [::]:30001 [::]:*
`.trim();
    const ports = parseSsListeningPorts(sample);
    expect([...ports].filter((k) => k.endsWith(":30001"))).toEqual(["tcp:30001"]);
  });
});

describe("buildExternallyBusyFromSs + reconcileBusyPorts", () => {
  let db: Database;

  beforeEach(() => {
    db = openDb();
  });

  test("first-time allocation: nginx on candidate port is busy despite DB row (empty ownBoundPorts)", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.40");
    const exit = insertVpnProfile(db, "exit", "198.51.100.41");
    insertRelayPair(db, 3, entry, exit);
    const allocated = allocatePortsForPair(db, { pairId: 3, entryProfileId: entry, exitProfileId: exit });
    const hy2Port = allocated.entry.hy2!.port;

    const ssOut = `udp UNCONN 0 0 0.0.0.0:${hy2Port} 0.0.0.0:* users:(("nginx",pid=99,fd=3))`;
    const busy = buildExternallyBusyFromSs({ stdout: ssOut, ownBoundPorts: new Set() });
    expect(busy.has(`udp:${hy2Port}`)).toBe(true);

    const bbKey = backboneLinkKey(entry, exit);
    const bbNs = pairNamespace(3);
    const moves = reconcileBusyPorts(db, {
      pairId: 3,
      side: "entry",
      vpnProfileId: entry,
      backboneLinkKey: bbKey,
      backboneNamespace: bbNs,
      externallyBusy: busy,
      ownBoundPorts: new Set(),
    });
    expect(moves.length).toBe(1);
    expect(moves[0]?.newPort).not.toBe(hy2Port);
  });

  test("existing row on protected port 2053 is reassigned when nginx listens on [::]:2053", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.50");
    const exit = insertVpnProfile(db, "exit", "198.51.100.51");
    insertRelayPair(db, 4, entry, exit);
    allocatePortsForPair(db, { pairId: 4, entryProfileId: entry, exitProfileId: exit });

    db.query(
      `UPDATE host_port_allocations SET port = 2053 WHERE vpn_profile_id = ? AND purpose = 'selfsteal' AND side = 'entry'`,
    ).run(entry);

    const previousOwn = new Set(["tcp:2053"]);
    const ssOut = `tcp LISTEN 0 128 [::]:2053 [::]:* users:(("nginx",pid=1,fd=2))`;
    const busy = buildExternallyBusyFromSs({ stdout: ssOut, ownBoundPorts: previousOwn });
    expect(busy.has("tcp:2053")).toBe(true);

    const bbKey = backboneLinkKey(entry, exit);
    const moves = reconcileBusyPorts(db, {
      pairId: 4,
      side: "entry",
      vpnProfileId: entry,
      backboneLinkKey: bbKey,
      backboneNamespace: pairNamespace(4),
      externallyBusy: busy,
      ownBoundPorts: previousOwn,
    });
    expect(moves.some((m) => m.purpose === "selfsteal" && m.oldPort === 2053)).toBe(true);
  });

  test("protected port row with no listener still moves off reserved port", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.60");
    const exit = insertVpnProfile(db, "exit", "198.51.100.61");
    insertRelayPair(db, 5, entry, exit);
    allocatePortsForPair(db, { pairId: 5, entryProfileId: entry, exitProfileId: exit });
    db.query(
      `UPDATE host_port_allocations SET port = 8443 WHERE vpn_profile_id = ? AND purpose = 'xreality' AND side = 'entry'`,
    ).run(entry);

    const bbKey = backboneLinkKey(entry, exit);
    const moves = reconcileBusyPorts(db, {
      pairId: 5,
      side: "entry",
      vpnProfileId: entry,
      backboneLinkKey: bbKey,
      backboneNamespace: pairNamespace(5),
      externallyBusy: new Set(),
      ownBoundPorts: new Set(["tcp:8443"]),
    });
    expect(moves.some((m) => m.purpose === "xreality" && m.oldPort === 8443)).toBe(true);
  });
});

describe("getProtectedPortsForProfile", () => {
  test("includes ssh, mgmt tunnel local port, and PORT env", () => {
    const db = openDb();
    const profileId = insertVpnProfile(db, "p", "1.2.3.4", 2299);
    db.run(
      `INSERT INTO vpn_profile_mgmt_tunnels (profile_id, mode, enabled, local_port, client_uuid, reverse_domain)
       VALUES (?, 'vless-reality', 1, 29123, 'uuid', 'rev.example')`,
      [profileId],
    );
    const prev = process.env.PORT;
    process.env.PORT = "3001";
    try {
      const prot = getProtectedPortsForProfile(db, profileId);
      expect(prot.tcp.has(2299)).toBe(true);
      expect(prot.tcp.has(29123)).toBe(true);
      expect(prot.tcp.has(3001)).toBe(true);
      expect(prot.tcp.has(2053)).toBe(true);
      expect(prot.udp.has(53)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PORT;
      else process.env.PORT = prev;
    }
  });
});

describe("owned foreign listeners (pair nginx/caddy)", () => {
  const own = new Set(["tcp:39000", "tcp:25800"]);
  const allocated = {
    selfsteal_caddy: { port: 39_000, protocol: "tcp" as const, purpose: "selfsteal_caddy" },
    bb_tier2_xhttp_tls: { port: 25_800, protocol: "tcp" as const, purpose: "bb_tier2_xhttp_tls" },
  };
  const ownedMap = buildOwnedForeignListenersMap(allocated, own, {
    caddyMainPid: 99,
    tier2NginxPorts: new Set([25_800]),
  });

  test("re-apply: own caddy and tier2 nginx on allocated ports are not busy", () => {
    const stdout = [
      `tcp LISTEN 0 128 127.0.0.1:39000 0.0.0.0:* users:(("caddy",pid=99,fd=3))`,
      `tcp LISTEN 0 128 0.0.0.0:25800 0.0.0.0:* users:(("nginx",pid=1,fd=2),("nginx",pid=2,fd=2))`,
      `tcp LISTEN 0 128 [::]:25800 [::]:* users:(("nginx",pid=1,fd=3),("nginx",pid=2,fd=3))`,
    ].join("\n");
    const purposeByKey = new Map([
      ["tcp:39000", "selfsteal_caddy"],
      ["tcp:25800", "bb_tier2_xhttp_tls"],
    ]);
    const busy = buildExternallyBusyFromSs({
      stdout,
      ownBoundPorts: own,
      ownedForeignListeners: ownedMap,
      allocationPurposeByKey: purposeByKey,
    });
    expect(busy.has("tcp:39000")).toBe(false);
    expect(busy.has("tcp:25800")).toBe(false);
    const sockets = parseSsListeningSockets(stdout);
    const collisions = findFinalAllocationCollisions({
      side: "exit",
      protectedTcp: new Set(),
      protectedUdp: new Set(),
      sockets,
      ownBoundPorts: own,
      ownedForeignListeners: ownedMap,
      allocated,
    });
    expect(collisions).toHaveLength(0);
  });

  test("wrong caddy pid still collides", () => {
    const stdout = `tcp LISTEN 0 128 127.0.0.1:39000 0.0.0.0:* users:(("caddy",pid=100,fd=3))`;
    const busy = buildExternallyBusyFromSs({
      stdout,
      ownBoundPorts: own,
      ownedForeignListeners: ownedMap,
      allocationPurposeByKey: new Map([["tcp:39000", "selfsteal_caddy"]]),
    });
    expect(busy.has("tcp:39000")).toBe(true);
  });

  test("nginx on selfsteal_caddy port still collides", () => {
    const stdout = `tcp LISTEN 0 128 127.0.0.1:39000 0.0.0.0:* users:(("nginx",pid=1,fd=3))`;
    const sockets = parseSsListeningSockets(stdout);
    const collisions = findFinalAllocationCollisions({
      side: "exit",
      protectedTcp: new Set(),
      protectedUdp: new Set(),
      sockets,
      ownBoundPorts: own,
      ownedForeignListeners: ownedMap,
      allocated,
    });
    expect(collisions.some((c) => c.purpose === "selfsteal_caddy")).toBe(true);
  });

  test("tier2 nginx without conf evidence still collides when port not in evidence set", () => {
    const sparseMap = buildOwnedForeignListenersMap(allocated, own, { caddyMainPid: 99, tier2NginxPorts: new Set() });
    const stdout = `tcp LISTEN 0 128 0.0.0.0:25800 0.0.0.0:* users:(("nginx",pid=1,fd=2))`;
    const busy = buildExternallyBusyFromSs({
      stdout,
      ownBoundPorts: own,
      ownedForeignListeners: sparseMap,
      allocationPurposeByKey: new Map([["tcp:25800", "bb_tier2_xhttp_tls"]]),
    });
    expect(busy.has("tcp:25800")).toBe(true);
  });

  test("first-time allocation treats nginx/caddy as busy", () => {
    const stdout = `tcp LISTEN 0 128 0.0.0.0:25800 0.0.0.0:* users:(("nginx",pid=1,fd=2))`;
    const busy = buildExternallyBusyFromSs({ stdout, ownBoundPorts: new Set() });
    expect(busy.has("tcp:25800")).toBe(true);
  });

  test("formatPortCollisionError deduplicates process names", () => {
    const msg = formatPortCollisionError([
      {
        side: "exit",
        purpose: "bb_tier2_xhttp_tls",
        protocol: "tcp",
        port: 25_800,
        reason: "foreign_process",
        processNames: ["nginx", "nginx"],
      },
    ]);
    expect(msg).toContain("held by nginx");
    expect(msg).not.toContain("nginx, nginx");
  });
});

describe("findFinalAllocationCollisions", () => {
  test("preflight error lists foreign process on allocated port", () => {
    const sockets = parseSsListeningSockets(
      `tcp LISTEN 0 128 0.0.0.0:35000 0.0.0.0:* users:(("nginx",pid=9,fd=1))`,
    );
    const collisions = findFinalAllocationCollisions({
      side: "entry",
      protectedTcp: new Set([22]),
      protectedUdp: new Set([53]),
      sockets,
      ownBoundPorts: new Set(),
      allocated: {
        xreality: { port: 35_000, protocol: "tcp", purpose: "xreality", bindScope: "public" },
      },
    });
    expect(collisions).toHaveLength(1);
    const msg = formatPortCollisionError(collisions);
    expect(msg).toContain("nginx");
    expect(msg).toContain("xreality");
    expect(msg).toContain("35000");
  });
});