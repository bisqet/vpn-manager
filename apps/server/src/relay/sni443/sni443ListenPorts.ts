import type { Database } from "bun:sqlite";
import { legacyDirectRealitySni } from "./resolveSni";
import type { PairAllocatedPortRef } from "../pairAllocatedPortsSchema";
import type { RelayPairConfig } from "../types";
import type { RelayRenderContext } from "../relayRenderContext";
import { allocatedRealitySniOptional } from "./resolveSni";
import type { Sni443TcpProtocol } from "./constants";
import { getPairSniAllocationRows, upsertPairSniListenPorts } from "./hostSni443Db";

/** Sing-box profiles that need a second inbound (allocated SNI) when pool SNI ≠ legacy. */
export const SNI443_SINGBOX_ALTERNATE_PROTOCOLS = ["vision", "yahoo"] as const;
export type Sni443SingboxAlternateProtocol = (typeof SNI443_SINGBOX_ALTERNATE_PROTOCOLS)[number];

export function sni443AllocationPurposeKey(purpose: Sni443SingboxAlternateProtocol): string {
  return `${purpose}_sni443`;
}

function deterministicListenPorts(pairId: number, purpose: Sni443SingboxAlternateProtocol): {
  entry: number;
  exit: number;
} {
  const base = purpose === "vision" ? 46_800 : 47_800;
  const offset = pairId % 400;
  const port = base + offset;
  return { entry: port, exit: port };
}

export function needsSingboxSni443Alternate(
  config: RelayPairConfig,
  purpose: Sni443SingboxAlternateProtocol,
  allocatedSni: string,
): boolean {
  if (config.sni443?.enabled !== true) return false;
  const legacy = legacyDirectRealitySni(config, purpose);
  return allocatedSni.trim() !== legacy.trim();
}

export function stripSni443ListenPortsFromAllocated(config: RelayPairConfig): RelayPairConfig {
  if (!config.allocatedPorts) return config;
  const entry = { ...config.allocatedPorts.entry };
  const exit = { ...config.allocatedPorts.exit };
  let changed = false;
  for (const purpose of SNI443_SINGBOX_ALTERNATE_PROTOCOLS) {
    const key = sni443AllocationPurposeKey(purpose);
    if (entry[key] || exit[key]) changed = true;
    delete entry[key];
    delete exit[key];
  }
  if (!changed) return config;
  return { ...config, allocatedPorts: { ...config.allocatedPorts, entry, exit } };
}

export function clearSni443SingboxListenPorts(db: Database, pairId: number): void {
  for (const purpose of SNI443_SINGBOX_ALTERNATE_PROTOCOLS) {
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
  for (const purpose of SNI443_SINGBOX_ALTERNATE_PROTOCOLS) {
    const row = rows.find((r) => r.purpose === purpose);
    const key = sni443AllocationPurposeKey(purpose);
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
    config: RelayPairConfig;
    allocatedSnis: Record<string, string>;
  },
): RelayPairConfig {
  let config = args.config;
  if (!config.sni443?.enabled || !config.allocatedPorts) return config;

  for (const purpose of SNI443_SINGBOX_ALTERNATE_PROTOCOLS) {
    const sni = args.allocatedSnis[purpose];
    if (!sni) continue;
    if (!needsSingboxSni443Alternate(config, purpose, sni)) {
      upsertPairSniListenPorts(db, {
        pairId: args.pairId,
        purpose,
        entryStreamPort: null,
        exitListenPort: null,
      });
      continue;
    }
    const existing = getPairSniAllocationRows(db, args.pairId).find((r) => r.purpose === purpose);
    let entryPort = existing?.entry_stream_port ?? null;
    let exitPort = existing?.exit_listen_port ?? null;
    if (entryPort == null || exitPort == null) {
      const det = deterministicListenPorts(args.pairId, purpose);
      entryPort = det.entry;
      exitPort = det.exit;
    }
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
  if (
    !db ||
    !(SNI443_SINGBOX_ALTERNATE_PROTOCOLS as readonly string[]).includes(purpose)
  ) {
    return legacyEntryPort;
  }
  if (!needsSingboxSni443Alternate(config, purpose as Sni443SingboxAlternateProtocol, allocatedSni)) {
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