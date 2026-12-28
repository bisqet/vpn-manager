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
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext, statsPort } from "./relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildExitStatsProbeScript } from "./relayTrafficCollector";
import { renderXrayTieredSystemdUnits } from "./xrayTieredBackbone/renderSystemd";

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
    expect(moves[0]?.newPort).not.toBe(hy2Port);
    expect(moves[0]?.newPort).toBeGreaterThanOrEqual(12_000);
    expect(moves[0]?.newPort).toBeLessThanOrEqual(59_999);

    const again = allocatePortsForPair(db, { pairId: 3, entryProfileId: entry, exitProfileId: exit });
    expect(again.entry.hy2?.port).toBe(moves[0]?.newPort);
    expect(again.entry.hy2b?.port).toBe(allocated.entry.hy2b?.port);
  });

  test("protected ports including sshPort are never allocated", () => {
    const entry = insertVpnProfile(db, "entry", "198.51.100.50", 2222);
    const exit = insertVpnProfile(db, "exit", "198.51.100.51", 4422);
    insertRelayPair(db, 4, entry, exit);
    allocatePortsForPair(db, { pairId: 4, entryProfileId: entry, exitProfileId: exit });
    const forbidden = new Set([22, 53, 80, 443, 2053, 3000, 3001, 8443, 24443, 24444, 2222, 4422]);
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

describe("multi-chain isolation PR2", () => {
  test("two pairs sharing entry: rendered bundles have zero path/unit/nginx/firewall overlap", async () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "shared-entry", "198.51.100.100");
    const exitA = insertVpnProfile(db, "exit-a", "198.51.100.101");
    const exitB = insertVpnProfile(db, "exit-b", "198.51.100.102");
    insertRelayPair(db, 1, entry, exitA);
    insertRelayPair(db, 2, entry, exitB);

    const base = {
      entryAddresses: { ipv4: "198.51.100.100" },
      exitAddresses: { ipv4: "198.51.100.101" },
    };
    const alloc1 = allocatePortsForPair(db, {
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exitA,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const alloc2 = allocatePortsForPair(db, {
      pairId: 2,
      entryProfileId: entry,
      exitProfileId: exitB,
      yahooEnabled: true,
      yahooSlitokEnabled: true,
    });
    const config1 = withDefaultRelayConfig({
      ...base,
      name: "pair-1",
      allocatedPorts: alloc1,
      shareBackbone: true,
    });
    const config2 = withDefaultRelayConfig({
      ...base,
      name: "pair-2",
      exitAddresses: { ipv4: "198.51.100.102" },
      allocatedPorts: alloc2,
      shareBackbone: true,
    });
    const secrets = await generateRelayPairSecrets();
    const ctx1 = buildRelayRenderContext({
      pairId: 1,
      entryProfileId: entry,
      exitProfileId: exitA,
      config: config1,
    });
    const ctx2 = buildRelayRenderContext({
      pairId: 2,
      entryProfileId: entry,
      exitProfileId: exitB,
      config: config2,
    });
    const files1 = {
      ...renderEntryRelayFiles(config1, secrets, undefined, undefined, ctx1, {
        pairId: 1,
        entryProfileId: entry,
        exitProfileId: exitA,
      }).files,
      ...renderExitRelayFiles(config1, secrets, undefined, ctx1, {
        pairId: 1,
        entryProfileId: entry,
        exitProfileId: exitA,
      }).files,
    };
    const files2 = {
      ...renderEntryRelayFiles(config2, secrets, undefined, undefined, ctx2, {
        pairId: 2,
        entryProfileId: entry,
        exitProfileId: exitB,
      }).files,
      ...renderExitRelayFiles(config2, secrets, undefined, ctx2, {
        pairId: 2,
        entryProfileId: entry,
        exitProfileId: exitB,
      }).files,
    };
    const pairScoped = (p: string, ctx: typeof ctx1) =>
      p.includes(ctx.pairNs) ||
      p.includes(ctx.bbNs) ||
      p.includes(ctx.entry.backboneConfigDir) ||
      p.includes(ctx.exit.backboneConfigDir) ||
      p.includes(ctx.entry.subscriptionsDir) ||
      p.includes(ctx.exit.exitSidecarsDir);
    const overlap = [...Object.keys(files1)].filter((p) => pairScoped(p, ctx1) && pairScoped(p, ctx2) && p in files2);
    expect(overlap).toEqual([]);
    expect(ctx1.entry.systemd.backbone).not.toBe(ctx2.entry.systemd.backbone);
    expect(ctx1.entry.nginxSubsSnippet).not.toBe(ctx2.entry.nginxSubsSnippet);
    expect(ctx1.entry.iptablesChain).not.toBe(ctx2.entry.iptablesChain);
  });

  test("watchdog systemd unit sets env overrides for isolated backbone", async () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "10.0.0.1");
    const exit = insertVpnProfile(db, "exit", "10.0.0.2");
    insertRelayPair(db, 7, entry, exit);
    const allocated = allocatePortsForPair(db, { pairId: 7, entryProfileId: entry, exitProfileId: exit });
    const config = withDefaultRelayConfig({
      name: "p7",
      entryAddresses: { ipv4: "10.0.0.1" },
      exitAddresses: { ipv4: "10.0.0.2" },
      allocatedPorts: allocated,
    });
    const ctx = buildRelayRenderContext({
      pairId: 7,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
    });
    const units = renderXrayTieredSystemdUnits(ctx);
    const watchdogKey =
      Object.keys(units).find((k) => k.includes("watchdog") && k.includes(ctx.bbNs)) ?? "";
    const unit = units[watchdogKey];
    expect(unit).toBeDefined();
    expect(unit!).toContain(`Environment=ETC_DIR=${ctx.entry.backboneConfigDir}`);
    expect(unit).toContain(`Environment=STATE_DIR=${ctx.entry.backboneStateDir}`);
    expect(unit).toContain("Environment=XRAY_API_SERVER=127.0.0.1:");
    expect(unit).toContain("Environment=BACKBONE_ACTIVE_PROBE_PORT=");
    expect(unit).toContain(`Environment=BACKBONE_UNIT=${ctx.entry.systemd.backbone}`);
  });

  test("relayTrafficCollector uses per-pair allocated stats ports", () => {
    const db = openDb();
    const entry = insertVpnProfile(db, "entry", "10.0.0.3");
    const exit = insertVpnProfile(db, "exit", "10.0.0.4");
    insertRelayPair(db, 8, entry, exit);
    const allocated = allocatePortsForPair(db, { pairId: 8, entryProfileId: entry, exitProfileId: exit });
    const config = withDefaultRelayConfig({
      name: "p8",
      entryAddresses: { ipv4: "10.0.0.3" },
      exitAddresses: { ipv4: "10.0.0.4" },
      allocatedPorts: allocated,
    });
    const ctx = buildRelayRenderContext({
      pairId: 8,
      entryProfileId: entry,
      exitProfileId: exit,
      config,
    });
    const hy2Stats = statsPort(ctx, "hy2");
    const script = buildExitStatsProbeScript({
      statsSecret: "test-secret-value-32chars-min!!",
      statsPorts: {
        hy2: hy2Stats,
        hy2b: statsPort(ctx, "hy2b"),
        xrayExit: statsPort(ctx, "xrayExit"),
        singboxTuic: statsPort(ctx, "singboxTuic"),
        singboxVision: statsPort(ctx, "singboxVision"),
        singboxTuicV2ray: statsPort(ctx, "singboxTuicV2ray"),
        singboxVisionV2ray: statsPort(ctx, "singboxVisionV2ray"),
      },
    });
    expect(script).toContain(`127.0.0.1:${hy2Stats}/traffic?clear=1`);
    expect(script).not.toContain("127.0.0.1:19901/");
  });
});