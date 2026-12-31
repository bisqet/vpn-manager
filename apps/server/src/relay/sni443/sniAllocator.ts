import { randomInt } from "node:crypto";
import type { Database } from "bun:sqlite";
import { isIsolatedRelayPair } from "../isolatedRelay";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  DEFAULT_XHTTP_REALITY_SNI,
} from "../relaySidecarAuth";
import type { RelayPairConfig } from "../types";
import {
  DEFAULT_SNI443_POOL,
  SNI443_ALL_TCP_PROTOCOLS,
  SNI443_POOL_PROTOCOL_ORDER,
  type Sni443TcpProtocol,
} from "./constants";
import { isParentOrChildHostname, normalizeSniHostname } from "./hostname";
import {
  getPairSniAllocations,
  isSniTakenOnEntry,
  listUsedSnisOnEntry,
  upsertPairSniAllocation,
} from "./hostSni443Db";

export function defaultSniForPoolProtocol(purpose: Sni443TcpProtocol): string | null {
  switch (purpose) {
    case "vision":
      return DEFAULT_VISION_REALITY_SNI;
    case "yahoo":
      return DEFAULT_TCP_REALITY_SNI;
    case "xreality":
      return DEFAULT_XHTTP_REALITY_SNI;
    case "selfsteal":
      return null;
    default: {
      const _never: never = purpose;
      return _never;
    }
  }
}

export function parseSni443PoolFromAppSetting(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [...DEFAULT_SNI443_POOL];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
      return [...DEFAULT_SNI443_POOL];
    }
    return parsed.map((h) => normalizeSniHostname(h));
  } catch {
    return [...DEFAULT_SNI443_POOL];
  }
}

export function protocolsForSni443(config: RelayPairConfig): Sni443TcpProtocol[] {
  const requested = config.sni443?.protocols;
  if (requested?.length) {
    return requested.filter((p): p is Sni443TcpProtocol =>
      (SNI443_ALL_TCP_PROTOCOLS as readonly string[]).includes(p),
    );
  }
  return [...SNI443_ALL_TCP_PROTOCOLS];
}

function pickRandomPoolSni(free: string[]): string {
  if (free.length === 0) throw new Error("SNI443 pool exhausted for this entry host");
  const idx = randomInt(free.length);
  return free[idx]!;
}

function reserveWebsiteName(
  sni: string,
  reserved: ReadonlySet<string>,
  except?: string,
): boolean {
  for (const site of reserved) {
    if (except && site === except) continue;
    if (isParentOrChildHostname(sni, site)) return false;
  }
  return true;
}

export type EnsureSni443AllocationsResult = {
  allocated: Record<string, string>;
  warnings: string[];
};

/** Validates enabling sni443; throws on rejected pairs. */
export function assertSni443EnableAllowed(config: RelayPairConfig): void {
  if (config.adoption && !isIsolatedRelayPair(config)) {
    throw new Error("sni443: not supported on adopted legacy pairs");
  }
  if (!config.allocatedPorts) {
    throw new Error("sni443: pair has no allocatedPorts");
  }
  if (!isIsolatedRelayPair(config)) {
    throw new Error("sni443: only isolated pairs are supported");
  }
}

function selfOwnedSelfstealSni(config: RelayPairConfig, override?: string): string {
  const tlsName = config.exitAddresses.tlsName?.trim();
  if (!tlsName) throw new Error("sni443: exit tlsName required for selfsteal routing");
  const sni = normalizeSniHostname(override ?? tlsName);
  const pool = new Set(DEFAULT_SNI443_POOL.map((p) => p.toLowerCase()));
  if (pool.has(sni)) {
    throw new Error("sni443: selfsteal override must be a self-owned name, not a pool domain");
  }
  return sni;
}

/** Stable allocations persisted in DB; pool order: xreality before yahoo (shared default goes to xreality). */
export async function ensureSni443Allocations(
  db: Database,
  args: {
    pairId: number;
    entryProfileId: number;
    config: RelayPairConfig;
    pool?: string[];
    reservedWebsiteNames?: ReadonlySet<string>;
    /** When true, keep existing DB rows and only fill missing purposes. */
    stable?: boolean;
    /** Exit-side dest reachability probe for pool picks (§2.3). */
    probeDestReachable?: (sni: string) => Promise<boolean>;
  },
): Promise<EnsureSni443AllocationsResult> {
  const config = args.config;
  if (!config.sni443?.enabled) {
    return { allocated: {}, warnings: [] };
  }
  assertSni443EnableAllowed(config);

  const warnings: string[] = [];
  const protocols = protocolsForSni443(config);
  const pool = args.pool ?? parseSni443PoolFromAppSetting(null);
  const reserved = args.reservedWebsiteNames ?? new Set<string>();
  const existing = getPairSniAllocations(db, args.pairId);
  const usedOnHost = listUsedSnisOnEntry(db, args.entryProfileId, args.pairId);
  const allocated: Record<string, string> = { ...existing };

  const filterFreeSnis = (candidates: string[]) =>
    candidates.filter(
      (sni) =>
        !usedOnHost.has(sni) &&
        !isSniTakenOnEntry(db, args.entryProfileId, sni, args.pairId) &&
        reserveWebsiteName(sni, reserved),
    );

  const pickReachablePoolSni = async (
    purpose: Sni443TcpProtocol,
    preferred?: string | null,
  ): Promise<string> => {
    const candidates: string[] = [];
    if (preferred) candidates.push(normalizeSniHostname(preferred));
    for (const p of pool) {
      if (!candidates.includes(p)) candidates.push(p);
    }
    const free = filterFreeSnis(candidates);
    const probe = args.probeDestReachable;
  const tryList = free.length > 0 ? free : filterFreeSnis([...pool]);
    if (tryList.length === 0) {
      return pickRandomPoolSni(filterFreeSnis([...pool]));
    }
    for (const sni of tryList) {
      if (!probe) {
        usedOnHost.add(sni);
        return sni;
      }
      const ok = await probe(sni);
      if (ok) {
        usedOnHost.add(sni);
        return sni;
      }
      warnings.push(`${purpose}: dest probe failed for ${sni}; trying next pool entry`);
    }
    const fallback = pickRandomPoolSni(filterFreeSnis([...pool]));
    warnings.push(`${purpose}: no pool SNI passed dest probe; allocated ${fallback} without probe confirmation`);
    usedOnHost.add(fallback);
    return fallback;
  };

  if (protocols.includes("selfsteal")) {
    const override = config.sni443.overrides?.selfsteal;
    const sni = selfOwnedSelfstealSni(config, override);
    if (!args.stable || !allocated.selfsteal) {
      allocated.selfsteal = sni;
      upsertPairSniAllocation(db, {
        entryProfileId: args.entryProfileId,
        pairId: args.pairId,
        purpose: "selfsteal",
        sni,
      });
    }
  }

  for (const purpose of SNI443_POOL_PROTOCOL_ORDER) {
    if (!protocols.includes(purpose)) continue;
    if (args.stable && allocated[purpose]) continue;

    const override = config.sni443.overrides?.[purpose];
    if (override) {
      const sni = normalizeSniHostname(override);
      if (!reserveWebsiteName(sni, reserved)) {
        throw new Error(`sni443 override ${sni} conflicts with a website name on this entry host`);
      }
      if (isSniTakenOnEntry(db, args.entryProfileId, sni, args.pairId)) {
        throw new Error(`sni443 override ${sni} already allocated on this entry host`);
      }
      allocated[purpose] = sni;
      usedOnHost.add(sni);
      upsertPairSniAllocation(db, {
        entryProfileId: args.entryProfileId,
        pairId: args.pairId,
        purpose,
        sni,
      });
      continue;
    }

    const defaultSni = defaultSniForPoolProtocol(purpose);
    let sni: string;
    const defaultFree =
      defaultSni &&
      !usedOnHost.has(defaultSni) &&
      !isSniTakenOnEntry(db, args.entryProfileId, defaultSni, args.pairId) &&
      reserveWebsiteName(defaultSni, reserved);
    if (defaultFree) {
      const probe = args.probeDestReachable;
      const defaultOk = !probe || (await probe(defaultSni));
      if (defaultOk) {
        sni = defaultSni;
      } else {
        warnings.push(`${purpose}: default SNI ${defaultSni} failed dest probe`);
        sni = await pickReachablePoolSni(purpose, null);
      }
    } else {
      sni = await pickReachablePoolSni(purpose, null);
    }
    if (defaultSni && sni !== defaultSni && !defaultFree) {
      warnings.push(`${purpose}: default SNI ${defaultSni} was taken; allocated ${sni}`);
    }
    usedOnHost.add(sni);
    allocated[purpose] = sni;
    upsertPairSniAllocation(db, {
      entryProfileId: args.entryProfileId,
      pairId: args.pairId,
      purpose,
      sni,
    });
  }

  return { allocated, warnings };
}

export function syncConfigAllocatedFromDb(
  db: Database,
  pairId: number,
  config: RelayPairConfig,
): RelayPairConfig {
  if (!config.sni443?.enabled) return config;
  const allocated = getPairSniAllocations(db, pairId);
  return {
    ...config,
    sni443: {
      ...config.sni443,
      allocated,
    },
  };
}