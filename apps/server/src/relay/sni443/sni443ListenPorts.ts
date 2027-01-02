import type { Database } from "bun:sqlite";
import { legacyDirectRealitySni } from "./resolveSni";
import type { PairAllocatedPortRef } from "../pairAllocatedPortsSchema";
import type { RelayPairConfig } from "../types";
import type { RelayRenderContext } from "../relayRenderContext";
import { allocatedRealitySniOptional } from "./resolveSni";
import { SNI443_ALL_TCP_PROTOCOLS, type Sni443TcpProtocol } from "./constants";
import { getPairSniAllocationRows, upsertPairSniListenPorts } from "./hostSni443Db";
import type { RelaySide } from "../isolation";
import {
  allocatePortForPurpose,
  getProtectedPortsForProfile,
  isPortBlocked,
  loadUsedPortKeys,
  type PortPurposeSpec,
} from "../portAllocator";

/** Sing-box profiles that need a second inbound (allocated SNI) when pool SNI ≠ legacy. */
export const SNI443_SINGBOX_ALTERNATE_PROTOCOLS = ["vision", "yahoo"] as const;
export type Sni443SingboxAlternateProtocol = (typeof SNI443_SINGBOX_ALTERNATE_PROTOCOLS)[number];

export function sni443AllocationPurposeKey(purpose: Sni443SingboxAlternateProtocol): string {
  return `${purpose}_sni443`;
}

export function sni443TcpPurposeKey(purpose: Sni443TcpProtocol): string {
  return `${purpose}_sni443`;
}

const SNI443_LISTEN_BASE_BY_PURPOSE: Record<Sni443TcpProtocol, number> = {
  vision: 46_800,
  yahoo: 47_800,
  xreality: 48_800,
  selfsteal: 49_800,
};

export function needsSni443AlternateListen(
  config: RelayPairConfig,
  purpose: Sni443TcpProtocol,
  allocatedSni: string,
): boolean {
  if (config.sni443?.enabled !== true) return false;
  const legacy = legacyDirectRealitySni(config, purpose);
  return allocatedSni.trim() !== legacy.trim();
}

export function sni443ListenPortSpec(
  purpose: Sni443TcpProtocol,
  side: RelaySide,
): PortPurposeSpec {
  const key = sni443TcpPurposeKey(purpose);
  const base = SNI443_LISTEN_BASE_BY_PURPOSE[purpose];
  return {
    purpose: key,
    protocol: "tcp",
    bindScope: side === "entry" ? "public" : "loopback",
    basePort: base,
    side,
    category: "client",
    optional: true,
  };
}

export function preferredSni443ListenPort(pairId: number, purpose: Sni443TcpProtocol): number {
  return SNI443_LISTEN_BASE_BY_PURPOSE[purpose] + (pairId % 400);
}

function portHeldByOtherPair(
  db: Database,
  vpnProfileId: number,
  port: number,
  pairId: number,
): boolean {
  const row = db
    .query<{ relay_pair_id: number | null }, [number, number, number]>(
      `SELECT relay_pair_id FROM host_port_allocations
       WHERE vpn_profile_id = ? AND port = ? AND protocol = 'tcp'
         AND (relay_pair_id IS NULL OR relay_pair_id <> ?)
       LIMIT 1`,
    )
    .get(vpnProfileId, port, pairId);
  return row != null;
}

function sni443AllocationRow(
  db: Database,
  pairId: number,
  purpose: string,
  side: RelaySide,
): { port: number } | null {
  return (
    db
      .query<{ port: number }, [number, string, RelaySide]>(
        `SELECT port FROM host_port_allocations
         WHERE relay_pair_id = ? AND purpose = ? AND side = ? LIMIT 1`,
      )
      .get(pairId, purpose, side) ?? null
  );
}

function allocateSni443PortOnHost(
  db: Database,
  input: {
    pairId: number;
    vpnProfileId: number;
    side: RelaySide;
    purpose: Sni443TcpProtocol;
    preferPort: number;
  },
): number {
  const spec = sni443ListenPortSpec(input.purpose, input.side);
  const purposeKey = spec.purpose;
  const existing = sni443AllocationRow(db, input.pairId, purposeKey, input.side);
  if (existing) return existing.port;

  const protectedPorts = getProtectedPortsForProfile(db, input.vpnProfileId);
  const usedKeys = loadUsedPortKeys(db, input.vpnProfileId);
  let port: number;
  const prefer = input.preferPort;
  const preferFree =
    prefer >= 1 &&
    prefer <= 65_535 &&
    !isPortBlocked(prefer, "tcp", protectedPorts, usedKeys) &&
    !portHeldByOtherPair(db, input.vpnProfileId, prefer, input.pairId);
  if (preferFree) {
    port = prefer;
  } else {
    port = allocatePortForPurpose(spec, input.vpnProfileId, protectedPorts, usedKeys);
  }

  if (portHeldByOtherPair(db, input.vpnProfileId, port, input.pairId)) {
    throw new Error(
      `sni443 listen port ${port} on ${input.side} profile ${input.vpnProfileId} collides with another pair`,
    );
  }

  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, ?, 'tcp', ?, ?, ?)`,
  ).run(
    input.vpnProfileId,
    input.pairId,
    input.side,
    spec.bindScope,
    port,
    purposeKey,
  );
  usedKeys.add(`tcp:${port}`);
  return port;
}

export function releaseSni443ListenPortAllocations(db: Database, pairId: number): void {
  const purposes = SNI443_ALL_TCP_PROTOCOLS.map((p) => sni443TcpPurposeKey(p));
  const placeholders = purposes.map(() => "?").join(", ");
  db.query(
    `DELETE FROM host_port_allocations WHERE relay_pair_id = ? AND purpose IN (${placeholders})`,
  ).run(pairId, ...purposes);
}

export function needsSingboxSni443Alternate(
  config: RelayPairConfig,
  purpose: Sni443SingboxAlternateProtocol,
  allocatedSni: string,
): boolean {
  return needsSni443AlternateListen(config, purpose, allocatedSni);
}

export function stripSni443ListenPortsFromAllocated(config: RelayPairConfig): RelayPairConfig {
  if (!config.allocatedPorts) return config;
  const entry = { ...config.allocatedPorts.entry };
  const exit = { ...config.allocatedPorts.exit };
  let changed = false;
  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    const key = sni443TcpPurposeKey(purpose);
    if (entry[key] || exit[key]) changed = true;
    delete entry[key];
    delete exit[key];
  }
  if (!changed) return config;
  return { ...config, allocatedPorts: { ...config.allocatedPorts, entry, exit } };
}

export function clearSni443SingboxListenPorts(db: Database, pairId: number): void {
  releaseSni443ListenPortAllocations(db, pairId);
  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    upsertPairSniListenPorts(db, {
      pairId,
      purpose,
      entryStreamPort: null,
      exitListenPort: null,
    });
  }
}

export function mergeSni443ListenPortsIntoAllocated(
  config: RelayPairConfig,
  db: Database,
  pairId: number,
): RelayPairConfig {
  if (!config.sni443?.enabled || !config.allocatedPorts) return config;
  const rows = getPairSniAllocationRows(db, pairId);
  const entry = { ...config.allocatedPorts.entry };
  const exit = { ...config.allocatedPorts.exit };
  let changed = false;
  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    const row = rows.find((r) => r.purpose === purpose);
    const key = sni443TcpPurposeKey(purpose);
    if (row?.entry_stream_port && row.exit_listen_port) {
      const ref: PairAllocatedPortRef = {
        port: row.entry_stream_port,
        protocol: "tcp",
        bindScope: "public",
        purpose: key,
      };
      const exitRef: PairAllocatedPortRef = {
        port: row.exit_listen_port,
        protocol: "tcp",
        bindScope: "loopback",
        purpose: key,
      };
      if (entry[key]?.port !== ref.port) changed = true;
      entry[key] = ref;
      exit[key] = exitRef;
    } else {
      if (entry[key] || exit[key]) changed = true;
      delete entry[key];
      delete exit[key];
    }
  }
  if (!changed) return config;
  return {
    ...config,
    allocatedPorts: {
      ...config.allocatedPorts,
      entry,
      exit,
    },
  };
}

/** Persist alternate sing-box listen ports and merge into config.allocatedPorts. */
export function ensureSni443SingboxListenPorts(
  db: Database,
  args: {
    pairId: number;
    entryProfileId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    allocatedSnis: Record<string, string>;
  },
): RelayPairConfig {
  let config = args.config;
  if (!config.sni443?.enabled || !config.allocatedPorts) return config;

  for (const purpose of SNI443_ALL_TCP_PROTOCOLS) {
    const sni = args.allocatedSnis[purpose];
    if (!sni) continue;
    if (!needsSni443AlternateListen(config, purpose, sni)) {
      const key = sni443TcpPurposeKey(purpose);
      db.query(`DELETE FROM host_port_allocations WHERE relay_pair_id = ? AND purpose = ?`).run(
        args.pairId,
        key,
      );
      upsertPairSniListenPorts(db, {
        pairId: args.pairId,
        purpose,
        entryStreamPort: null,
        exitListenPort: null,
      });
      continue;
    }
    const prefer = preferredSni443ListenPort(args.pairId, purpose);
    const entryPort = allocateSni443PortOnHost(db, {
      pairId: args.pairId,
      vpnProfileId: args.entryProfileId,
      side: "entry",
      purpose,
      preferPort: prefer,
    });
    const exitPort = allocateSni443PortOnHost(db, {
      pairId: args.pairId,
      vpnProfileId: args.exitProfileId,
      side: "exit",
      purpose,
      preferPort: prefer,
    });
    upsertPairSniListenPorts(db, {
      pairId: args.pairId,
      purpose,
      entryStreamPort: entryPort,
      exitListenPort: exitPort,
    });
  }

  config = mergeSni443ListenPortsIntoAllocated(config, db, args.pairId);
  return config;
}

export function entryStreamPortForSni443Route(
  db: Database | undefined,
  pairId: number,
  purpose: Sni443TcpProtocol,
  legacyEntryPort: number,
  config: RelayPairConfig,
  allocatedSni: string,
): number {
  if (!db) {
    return legacyEntryPort;
  }
  if (!needsSni443AlternateListen(config, purpose, allocatedSni)) {
    return legacyEntryPort;
  }
  const row = getPairSniAllocationRows(db, pairId).find((r) => r.purpose === purpose);
  return row?.entry_stream_port ?? legacyEntryPort;
}

export type SingboxSni443AlternateRenderInput = {
  vision?: { listenPort: number; serverName: string };
  tcpReality?: { listenPort: number; serverName: string };
};

/** Second sing-box inbound on exit (allocated SNI); stream-front uses matching entry port via rathole. */
export function singboxSni443AlternateRenderInput(
  config: RelayPairConfig,
  ctx: RelayRenderContext | undefined,
): SingboxSni443AlternateRenderInput | undefined {
  if (!ctx || config.sni443?.enabled !== true) return undefined;
  const out: SingboxSni443AlternateRenderInput = {};
  for (const purpose of SNI443_SINGBOX_ALTERNATE_PROTOCOLS) {
    const allocated = allocatedRealitySniOptional(config, purpose, ctx);
    if (!allocated || !needsSingboxSni443Alternate(config, purpose, allocated)) continue;
    const key = sni443AllocationPurposeKey(purpose);
    const exitPort = ctx.allocatedPorts.exit[key]?.port;
    if (exitPort == null) continue;
    if (purpose === "vision") {
      out.vision = { listenPort: exitPort, serverName: allocated };
    } else {
      out.tcpReality = { listenPort: exitPort, serverName: allocated };
    }
  }
  return out.vision || out.tcpReality ? out : undefined;
}