import type { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import { RELAY_ENTRY_STATS_PORTS, RELAY_STATS_PORTS } from "./relayStatsConfig";
import {
  backboneLinkKey,
  backboneNamespace,
  countChainsUsingBackboneLink,
  pairNamespace,
  type RelaySide,
} from "./isolation";
import type { PairAllocatedPorts, PairAllocatedPortRef } from "./types";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import { backbonePurposesForMode } from "./xrayTieredBackbone/tierCatalog";

export type PortProtocol = "tcp" | "udp";
export type BindScope = "public" | "loopback";

export type PortPurposeSpec = {
  purpose: string;
  protocol: PortProtocol;
  bindScope: BindScope;
  basePort: number;
  side: RelaySide;
  category: "client" | "backbone" | "stats";
  optional?: boolean;
};

const GLOBAL_PROTECTED_TCP = new Set([22, 53, 80, 443, 2053, 3000, 3001, 8443, 24443, 24444]);
const GLOBAL_PROTECTED_UDP = new Set([53]);

export const PUBLIC_PORT_MIN = 12_000;
export const PUBLIC_PORT_MAX = 59_999;

const LOOPBACK_RESERVED_RANGES: ReadonlyArray<readonly [number, number]> = [
  [10_000, 11_999],
  [18_000, 21_999],
  [26_800, 26_999],
  [28_000, 28_099],
  [29_000, 29_099],
  [39_000, 39_099],
] as const;

const PUBLIC_RANDOM_ATTEMPTS = 256;

export function isLoopbackReservedPublicPort(port: number): boolean {
  for (const [min, max] of LOOPBACK_RESERVED_RANGES) {
    if (port >= min && port <= max) return true;
  }
  return false;
}

export type ProtectedPortsProfile = {
  tcp: Set<number>;
  udp: Set<number>;
};

export function protectedPortsForProtocol(profile: ProtectedPortsProfile, protocol: PortProtocol): Set<number> {
  return protocol === "tcp" ? profile.tcp : profile.udp;
}

export const CLIENT_PORT_SPECS: PortPurposeSpec[] = [
  { purpose: "hy2", protocol: "udp", bindScope: "public", basePort: 30_000, side: "entry", category: "client" },
  { purpose: "hy2", protocol: "udp", bindScope: "public", basePort: 30_000, side: "exit", category: "client" },
  { purpose: "hy2b", protocol: "udp", bindScope: "public", basePort: 31_000, side: "entry", category: "client" },
  { purpose: "hy2b", protocol: "udp", bindScope: "public", basePort: 31_000, side: "exit", category: "client" },
  { purpose: "h3", protocol: "udp", bindScope: "public", basePort: 32_000, side: "entry", category: "client" },
  { purpose: "h3", protocol: "udp", bindScope: "public", basePort: 32_000, side: "exit", category: "client" },
  { purpose: "awg", protocol: "udp", bindScope: "public", basePort: 33_000, side: "entry", category: "client" },
  { purpose: "awg", protocol: "udp", bindScope: "public", basePort: 33_000, side: "exit", category: "client" },
  { purpose: "tuic", protocol: "udp", bindScope: "public", basePort: 34_000, side: "entry", category: "client" },
  { purpose: "tuic", protocol: "udp", bindScope: "public", basePort: 34_000, side: "exit", category: "client" },
  { purpose: "xreality", protocol: "tcp", bindScope: "public", basePort: 35_000, side: "entry", category: "client" },
  { purpose: "xreality", protocol: "tcp", bindScope: "public", basePort: 35_000, side: "exit", category: "client" },
  { purpose: "vision", protocol: "tcp", bindScope: "public", basePort: 36_000, side: "entry", category: "client" },
  { purpose: "vision", protocol: "tcp", bindScope: "public", basePort: 36_000, side: "exit", category: "client" },
  { purpose: "selfsteal", protocol: "tcp", bindScope: "public", basePort: 37_000, side: "entry", category: "client" },
  { purpose: "selfsteal", protocol: "tcp", bindScope: "public", basePort: 37_000, side: "exit", category: "client" },
  {
    purpose: "selfsteal_caddy",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 39_000,
    side: "exit",
    category: "client",
  },
  { purpose: "yahoo", protocol: "tcp", bindScope: "public", basePort: 38_000, side: "entry", category: "client", optional: true },
  { purpose: "yahoo", protocol: "tcp", bindScope: "public", basePort: 38_000, side: "exit", category: "client", optional: true },
  {
    purpose: "yahoo_slitok",
    protocol: "tcp",
    bindScope: "public",
    basePort: 38_000,
    side: "entry",
    category: "client",
    optional: true,
  },
  {
    purpose: "yahoo_slitok",
    protocol: "tcp",
    bindScope: "public",
    basePort: 38_000,
    side: "exit",
    category: "client",
    optional: true,
  },
  { purpose: "subs", protocol: "tcp", bindScope: "loopback", basePort: 18_400, side: "entry", category: "client" },
  {
    purpose: "cdnFallback",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 28_000,
    side: "exit",
    category: "client",
    optional: true,
  },
  {
    purpose: "entry_selfsteal_caddy",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 39_100,
    side: "entry",
    category: "client",
    optional: true,
  },
];

export const BACKBONE_PORT_SPECS: PortPurposeSpec[] = [
  { purpose: "bb_tier1_reality", protocol: "tcp", bindScope: "public", basePort: 24_800, side: "exit", category: "backbone" },
  { purpose: "bb_tier2_xhttp_tls", protocol: "tcp", bindScope: "public", basePort: 25_800, side: "exit", category: "backbone" },
  {
    purpose: "bb_tier2_xhttp_internal",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 26_800,
    side: "exit",
    category: "backbone",
  },
  { purpose: "bb_tier3_hy2", protocol: "udp", bindScope: "public", basePort: 27_000, side: "exit", category: "backbone" },
  {
    purpose: "bb_tier3_hy2_socks",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 11_000,
    side: "entry",
    category: "backbone",
  },
  { purpose: "bb_tier4_tuic", protocol: "udp", bindScope: "public", basePort: 27_500, side: "exit", category: "backbone" },
  {
    purpose: "bb_tier4_tuic_socks",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 11_500,
    side: "entry",
    category: "backbone",
  },
  { purpose: "bb_tier5_reverse", protocol: "tcp", bindScope: "public", basePort: 28_500, side: "entry", category: "backbone" },
  { purpose: "bb_tier6_cdn", protocol: "tcp", bindScope: "loopback", basePort: 29_000, side: "exit", category: "backbone" },
  { purpose: "bb_free1_ss2022", protocol: "tcp", bindScope: "public", basePort: 23_800, side: "exit", category: "backbone" },
  { purpose: "bb_free2_vless_tls", protocol: "tcp", bindScope: "public", basePort: 23_900, side: "exit", category: "backbone" },
  { purpose: "bb_free5_vless_grpc", protocol: "tcp", bindScope: "public", basePort: 24_300, side: "exit", category: "backbone" },
  { purpose: "bb_xray_api", protocol: "tcp", bindScope: "loopback", basePort: 10_100, side: "entry", category: "backbone" },
  { purpose: "bb_xray_api_in", protocol: "tcp", bindScope: "loopback", basePort: 10_300, side: "entry", category: "backbone" },
  { purpose: "bb_tier5_portal_in", protocol: "tcp", bindScope: "loopback", basePort: 10_500, side: "entry", category: "backbone" },
  {
    purpose: "bb_active_probe_socks",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 18_100,
    side: "entry",
    category: "backbone",
  },
  ...([1, 2, 3, 4, 5, 6, 7, 8] as const).map(
    (n): PortPurposeSpec => ({
      purpose: `bb_tier_probe_${n}`,
      protocol: "tcp",
      bindScope: "loopback",
      basePort: 18_200 + (n - 1),
      side: "entry",
      category: "backbone",
    }),
  ),
  { purpose: "bb_ru_hub_socks", protocol: "tcp", bindScope: "loopback", basePort: 10_900, side: "exit", category: "backbone" },
  {
    purpose: "bb_chain_socks",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 11_600,
    side: "entry",
    category: "backbone",
    optional: true,
  },
  {
    purpose: "bb_chain_dial_local",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 11_650,
    side: "entry",
    category: "backbone",
    optional: true,
  },
  {
    purpose: "bb_chain_gw",
    protocol: "tcp",
    bindScope: "loopback",
    basePort: 11_700,
    side: "exit",
    category: "backbone",
    optional: true,
  },
];

const STATS_BASE = 20_000;

function statsPortSpecs(): PortPurposeSpec[] {
  const keys = [...Object.keys(RELAY_STATS_PORTS), "xrayCdn"];
  return keys.map((key, index) => ({
    purpose: `stats_${key}`,
    protocol: "tcp" as const,
    bindScope: "loopback" as const,
    basePort: STATS_BASE + index,
    side: "exit" as const,
    category: "stats" as const,
  }));
}

const ENTRY_STATS_BASE = 20_100;

function entryStatsPortSpecs(): PortPurposeSpec[] {
  return Object.keys(RELAY_ENTRY_STATS_PORTS).map((key, index) => ({
    purpose: `stats_entry_${key}`,
    protocol: "tcp" as const,
    bindScope: "loopback" as const,
    basePort: ENTRY_STATS_BASE + index,
    side: "entry" as const,
    category: "stats" as const,
    optional: true,
  }));
}

const PURPOSE_BY_NAME = new Map<string, PortPurposeSpec>();
for (const spec of [
  ...CLIENT_PORT_SPECS,
  ...BACKBONE_PORT_SPECS,
  ...statsPortSpecs(),
  ...entryStatsPortSpecs(),
]) {
  PURPOSE_BY_NAME.set(spec.purpose, spec);
}

export function getPurposeSpec(purpose: string): PortPurposeSpec | undefined {
  return PURPOSE_BY_NAME.get(purpose);
}

export function getProtectedPortsForProfile(db: Database, vpnProfileId: number): ProtectedPortsProfile {
  const row = db
    .query<{ ssh_port: number }, [number]>(`SELECT ssh_port FROM vpn_profiles WHERE id = ?`)
    .get(vpnProfileId);
  const sshPort = row?.ssh_port ?? 22;
  const tcp = new Set(GLOBAL_PROTECTED_TCP);
  tcp.add(sshPort);

  const tunnelRows = db
    .query<{ local_port: number }, [number]>(
      `SELECT local_port FROM vpn_profile_mgmt_tunnels
       WHERE profile_id = ? AND enabled = 1 AND local_port > 0`,
    )
    .all(vpnProfileId);
  for (const t of tunnelRows) {
    tcp.add(t.local_port);
  }

  const apiPort = Number(process.env.PORT);
  if (Number.isFinite(apiPort) && apiPort >= 1 && apiPort <= 65_535) {
    tcp.add(apiPort);
  }

  return { tcp, udp: new Set(GLOBAL_PROTECTED_UDP) };
}

export function loadUsedPortKeys(db: Database, vpnProfileId: number): Set<string> {
  const rows = db
    .query<{ port: number; protocol: PortProtocol }, [number]>(
      `SELECT port, protocol FROM host_port_allocations WHERE vpn_profile_id = ?`,
    )
    .all(vpnProfileId);
  return new Set(rows.map((r) => `${r.protocol}:${r.port}`));
}

function isPortBlocked(
  port: number,
  protocol: PortProtocol,
  protectedPorts: ProtectedPortsProfile,
  usedKeys: Set<string>,
  externallyBusy?: Set<string>,
): boolean {
  if (port < 1 || port > 65_535) return true;
  if (protectedPortsForProtocol(protectedPorts, protocol).has(port)) return true;
  const key = `${protocol}:${port}`;
  if (usedKeys.has(key)) return true;
  if (externallyBusy?.has(key)) return true;
  return false;
}

export type FindNextFreePortInput = {
  vpnProfileId: number;
  protocol: PortProtocol;
  basePort: number;
  protectedPorts: ProtectedPortsProfile;
  usedKeys: Set<string>;
  externallyBusy?: Set<string>;
  excludePort?: number;
};

export function findNextFreePort(input: FindNextFreePortInput): number {
  const { protocol, basePort, protectedPorts, usedKeys, externallyBusy, excludePort } = input;
  for (let port = basePort; port <= 65_535; port++) {
    if (excludePort !== undefined && port === excludePort) continue;
    if (isPortBlocked(port, protocol, protectedPorts, usedKeys, externallyBusy)) continue;
    return port;
  }
  throw new Error(`portAllocator: no free ${protocol} port from ${basePort} for profile ${input.vpnProfileId}`);
}

export type FindRandomFreePublicPortInput = Omit<FindNextFreePortInput, "basePort">;

function publicPortCandidateAllowed(
  port: number,
  protocol: PortProtocol,
  protectedPorts: ProtectedPortsProfile,
  usedKeys: Set<string>,
  externallyBusy: Set<string> | undefined,
  excludePort: number | undefined,
): boolean {
  if (port < PUBLIC_PORT_MIN || port > PUBLIC_PORT_MAX) return false;
  if (isLoopbackReservedPublicPort(port)) return false;
  if (excludePort !== undefined && port === excludePort) return false;
  return !isPortBlocked(port, protocol, protectedPorts, usedKeys, externallyBusy);
}

export function findRandomFreePublicPort(input: FindRandomFreePublicPortInput): number {
  const { protocol, protectedPorts, usedKeys, externallyBusy, excludePort, vpnProfileId } = input;
  for (let attempt = 0; attempt < PUBLIC_RANDOM_ATTEMPTS; attempt++) {
    const port = randomInt(PUBLIC_PORT_MIN, PUBLIC_PORT_MAX + 1);
    if (publicPortCandidateAllowed(port, protocol, protectedPorts, usedKeys, externallyBusy, excludePort)) {
      return port;
    }
  }

  const span = PUBLIC_PORT_MAX - PUBLIC_PORT_MIN + 1;
  const startOffset = randomInt(0, span);
  for (let i = 0; i < span; i++) {
    const port = PUBLIC_PORT_MIN + ((startOffset + i) % span);
    if (publicPortCandidateAllowed(port, protocol, protectedPorts, usedKeys, externallyBusy, excludePort)) {
      return port;
    }
  }

  throw new Error(
    `portAllocator: no free public ${protocol} port in ${PUBLIC_PORT_MIN}-${PUBLIC_PORT_MAX} for profile ${vpnProfileId}`,
  );
}

export function allocatePortForPurpose(
  spec: PortPurposeSpec,
  vpnProfileId: number,
  protectedPorts: ProtectedPortsProfile,
  usedKeys: Set<string>,
  externallyBusy?: Set<string>,
  excludePort?: number,
): number {
  if (spec.bindScope === "loopback") {
    return findNextFreePort({
      vpnProfileId,
      protocol: spec.protocol,
      basePort: spec.basePort,
      protectedPorts,
      usedKeys,
      externallyBusy,
      excludePort,
    });
  }
  return findRandomFreePublicPort({
    vpnProfileId,
    protocol: spec.protocol,
    protectedPorts,
    usedKeys,
    externallyBusy,
    excludePort,
  });
}

type AllocationRow = {
  port: number;
  protocol: PortProtocol;
  bind_scope: BindScope;
  purpose: string;
  side: RelaySide;
};

function pairAlreadyAllocated(db: Database, pairId: number): boolean {
  const rows = db
    .query<{ purpose: string }, [number]>(`SELECT purpose FROM host_port_allocations WHERE relay_pair_id = ?`)
    .all(pairId);
  return rows.some((r) => !/^cdn_pair/.test(r.purpose));
}

function rowsToAllocatedPorts(
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
  shareBackbone: boolean,
  rows: AllocationRow[],
): PairAllocatedPorts {
  const entry: Record<string, PairAllocatedPortRef> = {};
  const exit: Record<string, PairAllocatedPortRef> = {};
  for (const row of rows) {
    const ref: PairAllocatedPortRef = {
      port: row.port,
      protocol: row.protocol,
      bindScope: row.bind_scope,
      purpose: row.purpose,
    };
    const bucket = row.side === "entry" ? entry : exit;
    bucket[row.purpose] = ref;
  }
  return {
    backboneLinkKey: backboneLinkKey(entryProfileId, exitProfileId),
    shareBackbone,
    entry,
    exit,
  };
}

function collectAllRowsForPair(
  db: Database,
  pairId: number,
  bbKey: string,
  bbNs: string,
  shareBackbone: boolean,
): AllocationRow[] {
  if (shareBackbone) {
    return db
      .query<AllocationRow, [number, string, string]>(
        `SELECT port, protocol, bind_scope, purpose, side FROM host_port_allocations
         WHERE relay_pair_id = ?
            OR backbone_link_key = ?
            OR backbone_link_key = ?`,
      )
      .all(pairId, bbKey, bbNs);
  }
  return db
    .query<AllocationRow, [number, string]>(
      `SELECT port, protocol, bind_scope, purpose, side FROM host_port_allocations
       WHERE relay_pair_id = ?
          OR backbone_link_key = ?`,
    )
    .all(pairId, bbNs);
}

function allocatedPurposeKeys(
  db: Database,
  pairId: number,
  bbKey: string,
  bbNs: string,
  shareBackbone: boolean,
): Set<string> {
  const rows = collectAllRowsForPair(db, pairId, bbKey, bbNs, shareBackbone);
  return new Set(rows.map((r) => `${r.side}:${r.purpose}`));
}

function backfillMissingPortsForPair(db: Database, input: AllocatePortsForPairInput): void {
  const shareBackbone = input.shareBackbone ?? true;
  const bbKey = backboneLinkKey(input.entryProfileId, input.exitProfileId);
  const bbNs = backboneNamespace({
    pairId: input.pairId,
    entryProfileId: input.entryProfileId,
    exitProfileId: input.exitProfileId,
    shareBackbone,
  });
  const existing = allocatedPurposeKeys(db, input.pairId, bbKey, bbNs, shareBackbone);

  const optionalPurposes = new Set<string>();
  if (!input.yahooEnabled) optionalPurposes.add("yahoo");
  if (!input.yahooSlitokEnabled) optionalPurposes.add("yahoo_slitok");
  if (!input.cdnFallbackEnabled) optionalPurposes.add("cdnFallback");

  const backboneMode = input.effectiveBackboneMode ?? "censored";
  const allowedBackbone = backbonePurposesForMode(backboneMode, {
    includeChainGateway: input.chainGatewayPorts === true,
  });
  const specs = [
    ...CLIENT_PORT_SPECS.filter((s) => !s.optional || !optionalPurposes.has(s.purpose)),
    ...BACKBONE_PORT_SPECS.filter((s) => allowedBackbone.has(s.purpose)),
    ...statsPortSpecs(),
    ...entryStatsPortSpecs(),
  ];

  const insert = db.query<
    void,
    [number, number | null, string | null, RelaySide, PortProtocol, BindScope, number, string]
  >(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = db.transaction(() => {
    for (const spec of specs) {
      const key = `${spec.side}:${spec.purpose}`;
      if (existing.has(key)) continue;

      const vpnProfileId = spec.side === "entry" ? input.entryProfileId : input.exitProfileId;
      const protectedPorts = getProtectedPortsForProfile(db, vpnProfileId);
      const usedKeys = loadUsedPortKeys(db, vpnProfileId);

      let relayPairId: number | null = input.pairId;
      let linkKey: string | null = null;

      if (spec.category === "backbone") {
        if (shareBackbone) {
          relayPairId = null;
          linkKey = bbKey;
          const reused = db
            .query<{ port: number }, [number, string, string]>(
              `SELECT port FROM host_port_allocations
               WHERE vpn_profile_id = ? AND backbone_link_key = ? AND purpose = ? LIMIT 1`,
            )
            .get(vpnProfileId, bbKey, spec.purpose);
          if (reused) continue;
        } else {
          relayPairId = input.pairId;
          linkKey = bbNs;
        }
      } else if (spec.category === "stats" || spec.category === "client") {
        linkKey = null;
        relayPairId = input.pairId;
      }

      const port = allocatePortForPurpose(
        spec,
        vpnProfileId,
        protectedPorts,
        usedKeys,
        externallyBusyForSpec(spec, input),
      );
      usedKeys.add(`${spec.protocol}:${port}`);

      insert.run(
        vpnProfileId,
        relayPairId,
        linkKey,
        spec.side,
        spec.protocol,
        spec.bindScope,
        port,
        spec.purpose,
      );
      existing.add(key);
    }
  });
  tx();
}

export type AllocatePortsForPairInput = {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  shareBackbone?: boolean;
  yahooEnabled?: boolean;
  yahooSlitokEnabled?: boolean;
  cdnFallbackEnabled?: boolean;
  effectiveBackboneMode?: EffectiveBackboneNetworkMode;
  /** Stage-2 chain gateway loopback ports (only when entry hop uses early_terminate). */
  chainGatewayPorts?: boolean;
  /** Extra busy port keys (`tcp:443`) per side — legacy listeners during conversion allocation. */
  externallyBusy?: { entry?: Set<string>; exit?: Set<string> };
};

function externallyBusyForSpec(
  spec: PortPurposeSpec,
  input: AllocatePortsForPairInput,
): Set<string> | undefined {
  const sideBusy = spec.side === "entry" ? input.externallyBusy?.entry : input.externallyBusy?.exit;
  return sideBusy && sideBusy.size > 0 ? sideBusy : undefined;
}

export function allocatePortsForPair(db: Database, input: AllocatePortsForPairInput): PairAllocatedPorts {
  const shareBackbone = input.shareBackbone ?? true;
  const bbKey = backboneLinkKey(input.entryProfileId, input.exitProfileId);
  const pairNs = pairNamespace(input.pairId);
  const bbNs = backboneNamespace({
    pairId: input.pairId,
    entryProfileId: input.entryProfileId,
    exitProfileId: input.exitProfileId,
    shareBackbone,
  });

  if (pairAlreadyAllocated(db, input.pairId)) {
    backfillMissingPortsForPair(db, input);
    const all = collectAllRowsForPair(db, input.pairId, bbKey, bbNs, shareBackbone);
    return rowsToAllocatedPorts(input.pairId, input.entryProfileId, input.exitProfileId, shareBackbone, all);
  }

  const optionalPurposes = new Set<string>();
  if (!input.yahooEnabled) {
    optionalPurposes.add("yahoo");
  }
  if (!input.yahooSlitokEnabled) {
    optionalPurposes.add("yahoo_slitok");
  }
  if (!input.cdnFallbackEnabled) {
    optionalPurposes.add("cdnFallback");
  }

  const backboneMode = input.effectiveBackboneMode ?? "censored";
  const allowedBackbone = backbonePurposesForMode(backboneMode, {
    includeChainGateway: input.chainGatewayPorts === true,
  });
  const specs = [
    ...CLIENT_PORT_SPECS.filter((s) => !s.optional || !optionalPurposes.has(s.purpose)),
    ...BACKBONE_PORT_SPECS.filter((s) => allowedBackbone.has(s.purpose)),
    ...statsPortSpecs(),
    ...entryStatsPortSpecs(),
  ];

  const insert = db.query<
    void,
    [number, number | null, string | null, RelaySide, PortProtocol, BindScope, number, string]
  >(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = db.transaction(() => {
    for (const spec of specs) {
      const vpnProfileId = spec.side === "entry" ? input.entryProfileId : input.exitProfileId;
      const protectedPorts = getProtectedPortsForProfile(db, vpnProfileId);
      const usedKeys = loadUsedPortKeys(db, vpnProfileId);

      let relayPairId: number | null = input.pairId;
      let linkKey: string | null = null;

      if (spec.category === "backbone") {
        if (shareBackbone) {
          relayPairId = null;
          linkKey = bbKey;
          const reused = db
            .query<{ port: number }, [number, string, string]>(
              `SELECT port FROM host_port_allocations
               WHERE vpn_profile_id = ? AND backbone_link_key = ? AND purpose = ? LIMIT 1`,
            )
            .get(vpnProfileId, bbKey, spec.purpose);
          if (reused) continue;
        } else {
          relayPairId = input.pairId;
          linkKey = bbNs;
        }
      } else if (spec.category === "stats" || spec.category === "client") {
        linkKey = null;
        relayPairId = input.pairId;
      }

      const port = allocatePortForPurpose(
        spec,
        vpnProfileId,
        protectedPorts,
        usedKeys,
        externallyBusyForSpec(spec, input),
      );
      usedKeys.add(`${spec.protocol}:${port}`);

      insert.run(
        vpnProfileId,
        relayPairId,
        linkKey,
        spec.side,
        spec.protocol,
        spec.bindScope,
        port,
        spec.purpose,
      );
    }
  });
  tx();

  const all = collectAllRowsForPair(db, input.pairId, bbKey, bbNs, shareBackbone);
  return rowsToAllocatedPorts(input.pairId, input.entryProfileId, input.exitProfileId, shareBackbone, all);
}

/** Dry-run port plan without persisting rows (for conversion preview). */
export function planPortsForPair(db: Database, input: AllocatePortsForPairInput): PairAllocatedPorts {
  const shareBackbone = input.shareBackbone ?? true;

  const optionalPurposes = new Set<string>();
  if (!input.yahooEnabled) optionalPurposes.add("yahoo");
  if (!input.yahooSlitokEnabled) optionalPurposes.add("yahoo_slitok");
  if (!input.cdnFallbackEnabled) optionalPurposes.add("cdnFallback");

  const backboneMode = input.effectiveBackboneMode ?? "censored";
  const allowedBackbone = backbonePurposesForMode(backboneMode, {
    includeChainGateway: input.chainGatewayPorts === true,
  });
  const specs = [
    ...CLIENT_PORT_SPECS.filter((s) => !s.optional || !optionalPurposes.has(s.purpose)),
    ...BACKBONE_PORT_SPECS.filter((s) => allowedBackbone.has(s.purpose)),
    ...statsPortSpecs(),
  ];

  const planned: AllocationRow[] = [];
  const entryUsed = loadUsedPortKeys(db, input.entryProfileId);
  const exitUsed = loadUsedPortKeys(db, input.exitProfileId);
  for (const k of input.externallyBusy?.entry ?? []) entryUsed.add(k);
  for (const k of input.externallyBusy?.exit ?? []) exitUsed.add(k);

  for (const spec of specs) {
    const vpnProfileId = spec.side === "entry" ? input.entryProfileId : input.exitProfileId;
    const protectedPorts = getProtectedPortsForProfile(db, vpnProfileId);
    const usedKeys = spec.side === "entry" ? entryUsed : exitUsed;
    const port = allocatePortForPurpose(
      spec,
      vpnProfileId,
      protectedPorts,
      usedKeys,
      externallyBusyForSpec(spec, input),
    );
    usedKeys.add(`${spec.protocol}:${port}`);
    planned.push({
      port,
      protocol: spec.protocol,
      bind_scope: spec.bindScope,
      purpose: spec.purpose,
      side: spec.side,
    });
  }

  return rowsToAllocatedPorts(input.pairId, input.entryProfileId, input.exitProfileId, shareBackbone, planned);
}

function allocationRowIsRotatablePublic(
  row: AllocationRow & { relay_pair_id: number | null; backbone_link_key: string | null; vpn_profile_id: number },
  pairId: number,
  bbKey: string,
  bbNs: string,
  shareBackbone: boolean,
): boolean {
  if (row.bind_scope !== "public") return false;
  const spec = getPurposeSpec(row.purpose);
  if (!spec || spec.category === "stats") return false;
  if (/^cdn_pair/.test(row.purpose)) return false;
  if (spec.category === "client") {
    return row.relay_pair_id === pairId;
  }
  if (spec.category === "backbone") {
    if (shareBackbone && row.backbone_link_key === bbKey && row.relay_pair_id == null) {
      return false;
    }
    return row.relay_pair_id === pairId || row.backbone_link_key === bbNs;
  }
  return false;
}

export type RotatePublicPortsForPairInput = AllocatePortsForPairInput & {
  /** When true, also rotate shared backbone_link_key allocations (default false). */
  rotateSharedBackbone?: boolean;
};

/** Replace this pair's public client (and non-shared backbone) ports with fresh random values. */
export function rotatePublicPortsForPair(db: Database, input: RotatePublicPortsForPairInput): PairAllocatedPorts {
  const shareBackbone = input.shareBackbone ?? true;
  const bbKey = backboneLinkKey(input.entryProfileId, input.exitProfileId);
  const bbNs = backboneNamespace({
    pairId: input.pairId,
    entryProfileId: input.entryProfileId,
    exitProfileId: input.exitProfileId,
    shareBackbone,
  });

  const rows = db
    .query<
      AllocationRow & {
        id: number;
        relay_pair_id: number | null;
        backbone_link_key: string | null;
        vpn_profile_id: number;
      },
      [number, string, string]
    >(
      `SELECT id, port, protocol, bind_scope, purpose, side, vpn_profile_id, relay_pair_id, backbone_link_key
       FROM host_port_allocations
       WHERE relay_pair_id = ?
          OR backbone_link_key IN (?, ?)`,
    )
    .all(input.pairId, bbKey, bbNs);

  const tx = db.transaction(() => {
    for (const row of rows) {
      if (!allocationRowIsRotatablePublic(row, input.pairId, bbKey, bbNs, shareBackbone)) continue;
      if (shareBackbone && !input.rotateSharedBackbone && row.backbone_link_key === bbKey && row.relay_pair_id == null) {
        continue;
      }
      const vpnProfileId = row.vpn_profile_id;
      const protectedPorts = getProtectedPortsForProfile(db, vpnProfileId);
      const usedKeys = loadUsedPortKeys(db, vpnProfileId);
      const oldKey = `${row.protocol}:${row.port}`;
      usedKeys.delete(oldKey);

      const spec = getPurposeSpec(row.purpose);
      if (!spec) continue;
      const next = allocatePortForPurpose(spec, vpnProfileId, protectedPorts, usedKeys, undefined, row.port);
      db.query(`UPDATE host_port_allocations SET port = ? WHERE id = ?`).run(next, row.id);
      usedKeys.add(`${row.protocol}:${next}`);
    }
  });
  tx();

  const all = collectAllRowsForPair(db, input.pairId, bbKey, bbNs, shareBackbone);
  return rowsToAllocatedPorts(input.pairId, input.entryProfileId, input.exitProfileId, shareBackbone, all);
}

export type PortReassignment = {
  purpose: string;
  protocol: PortProtocol;
  oldPort: number;
  newPort: number;
};

export function releasePortsForPair(
  db: Database,
  pairId: number,
  opts: { releaseSharedBackboneIfUnused: boolean; entryProfileId: number; exitProfileId: number },
): void {
  const bbKey = backboneLinkKey(opts.entryProfileId, opts.exitProfileId);
  const tx = db.transaction(() => {
    db.query(`DELETE FROM host_port_allocations WHERE relay_pair_id = ?`).run(pairId);
    if (opts.releaseSharedBackboneIfUnused) {
      const chainPeers = countChainsUsingBackboneLink(db, opts.entryProfileId, opts.exitProfileId, pairId);
      const allocPeers =
        db
          .query<{ c: number }, [number, number, number]>(
            `SELECT COUNT(DISTINCT relay_pair_id) AS c FROM host_port_allocations
             WHERE relay_pair_id IS NOT NULL AND relay_pair_id <> ?
               AND vpn_profile_id IN (?, ?)`,
          )
          .get(pairId, opts.entryProfileId, opts.exitProfileId)?.c ?? 0;
      if (chainPeers === 0 && allocPeers === 0) {
        db.query(`DELETE FROM host_port_allocations WHERE backbone_link_key = ?`).run(bbKey);
      }
    }
  });
  tx();
}

/** Map profile+side ports for overlap checks in tests. */
export function portsOnProfile(db: Database, vpnProfileId: number): Set<string> {
  return loadUsedPortKeys(db, vpnProfileId);
}