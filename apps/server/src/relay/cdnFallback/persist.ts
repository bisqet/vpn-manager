import type { Database } from "bun:sqlite";
import { findNextFreePort, getProtectedPortsForProfile, loadUsedPortKeys } from "../portAllocator";
import { xrayCdnStatsPort } from "../relayStatsConfig";
import { backboneVlessUuidFromSyncKey } from "../xrayTieredBackbone/vlessUuid";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  CdnDomainConflictError,
  embeddedCdnPairsOnExit,
  embeddedPairsOnExitDomain,
  resolveNginxConfNameForPair,
  validateCdnShareOnWrite,
} from "./domains";
import { ensureCdnFallbackSecrets } from "./secrets";
import {
  activeCdnFallback,
  cdnDeliveryDomainResolved,
  cdnFallbackEndpointSchema,
  type CdnFallbackEndpoint,
} from "./schema";
import {
  CdnValidationError,
  normalizeCdnXhttpPath,
  normalizeDeliveryDomain,
  validateCdnXhttpPathForWrite,
  validateDeliveryDomainForWrite,
} from "./validation";

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k as keyof T] = v as T[keyof T];
  }
  return out;
}

export function mergeCdnFallbackPatch(
  existing: CdnFallbackEndpoint | undefined | null,
  patch: Partial<CdnFallbackEndpoint> | null | undefined,
): CdnFallbackEndpoint | undefined {
  if (patch === undefined) return existing ?? undefined;
  if (patch === null) {
    const base = existing ?? cdnFallbackEndpointSchema.parse({ enabled: false });
    return cdnFallbackEndpointSchema.parse({ ...base, enabled: false });
  }
  const base = existing ?? { enabled: false };
  const merged = { ...base, ...stripUndefined(patch as Record<string, unknown>) };
  return cdnFallbackEndpointSchema.parse(merged);
}

function cdnPairPurpose(pairId: number): string {
  return `cdn_pair_p${pairId}`;
}

function cdnPairStatsPurpose(pairId: number): string {
  return `cdn_pair_stats_p${pairId}`;
}

function addConfiguredCdnPortsToUsedKeys(
  db: Database,
  exitProfileId: number,
  usedKeys: Set<string>,
  excludeRelayPairId?: number,
): void {
  for (const p of embeddedCdnPairsOnExit(db, exitProfileId)) {
    if (excludeRelayPairId != null && p.relayPairId === excludeRelayPairId) continue;
    const port = p.cdnFallback.xrayCdnListenPort;
    if (port > 0) {
      usedKeys.add(`tcp:${port}`);
      usedKeys.add(`tcp:${xrayCdnStatsPort(port)}`);
    }
  }
  const endpointRows = db
    .query<{ listen_port: number }, [number]>("SELECT listen_port FROM cdn_endpoints WHERE origin_profile_id = ?")
    .all(exitProfileId);
  for (const row of endpointRows) {
    if (row.listen_port > 0) {
      usedKeys.add(`tcp:${row.listen_port}`);
      usedKeys.add(`tcp:${xrayCdnStatsPort(row.listen_port)}`);
    }
  }
}

function findFreeCdnListenPort(db: Database, exitProfileId: number, pairId: number): number {
  const protectedPorts = getProtectedPortsForProfile(db, exitProfileId);
  const usedKeys = loadUsedPortKeys(db, exitProfileId);
  addConfiguredCdnPortsToUsedKeys(db, exitProfileId, usedKeys);
  for (let port = 28_000; port <= 65_535; port++) {
    const stats = xrayCdnStatsPort(port);
    if (usedKeys.has(`tcp:${port}`) || usedKeys.has(`tcp:${stats}`)) continue;
    if (protectedPorts.tcp.has(port) || protectedPorts.tcp.has(stats)) continue;
    return port;
  }
  throw new Error(`cdn fallback: no free loopback port pair on exit profile ${exitProfileId} for pair ${pairId}`);
}

function allocateCdnListenPortIfNeeded(db: Database, exitProfileId: number, pairId: number): number {
  const existing = db
    .query<{ port: number }, [number, string]>(
      "SELECT port FROM host_port_allocations WHERE relay_pair_id = ? AND purpose = ?",
    )
    .get(pairId, cdnPairPurpose(pairId));
  if (existing?.port) return existing.port;

  const port = findFreeCdnListenPort(db, exitProfileId, pairId);
  const statsPort = xrayCdnStatsPort(port);
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(exitProfileId, pairId, port, cdnPairPurpose(pairId));
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(exitProfileId, pairId, statsPort, cdnPairStatsPurpose(pairId));
  return port;
}

export function ensureCdnPortReservationsOnApply(
  db: Database,
  exitProfileId: number,
  pairId: number,
  cf: CdnFallbackEndpoint,
): void {
  if (cf.scopedHostFiles !== true) return;
  const listenPurpose = cdnPairPurpose(pairId);
  const statsPurpose = cdnPairStatsPurpose(pairId);
  const listenRow = db
    .query<{ port: number }, [number, string]>(
      "SELECT port FROM host_port_allocations WHERE relay_pair_id = ? AND purpose = ?",
    )
    .get(pairId, listenPurpose);
  const statsRow = db
    .query<{ port: number }, [number, string]>(
      "SELECT port FROM host_port_allocations WHERE relay_pair_id = ? AND purpose = ?",
    )
    .get(pairId, statsPurpose);
  if (listenRow?.port === cf.xrayCdnListenPort && statsRow?.port === xrayCdnStatsPort(cf.xrayCdnListenPort)) {
    return;
  }
  if (listenRow || statsRow) {
    db.query(`DELETE FROM host_port_allocations WHERE relay_pair_id = ? AND purpose IN (?, ?)`).run(
      pairId,
      listenPurpose,
      statsPurpose,
    );
  }
  const port = cf.xrayCdnListenPort;
  const statsPort = xrayCdnStatsPort(port);
  const usedKeys = loadUsedPortKeys(db, exitProfileId);
  addConfiguredCdnPortsToUsedKeys(db, exitProfileId, usedKeys, pairId);
  if (usedKeys.has(`tcp:${port}`) || usedKeys.has(`tcp:${statsPort}`)) {
    throw new Error(
      `CDN listen port ${port} or stats port ${statsPort} is already allocated on exit profile ${exitProfileId}`,
    );
  }
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(exitProfileId, pairId, port, listenPurpose);
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(exitProfileId, pairId, statsPort, statsPurpose);
}

function exitHasOtherCdnConsumers(db: Database, exitProfileId: number, pairId: number): boolean {
  const others = embeddedCdnPairsOnExit(db, exitProfileId).filter((p) => p.relayPairId !== pairId);
  if (others.length > 0) return true;
  const ep = db
    .query<{ c: number }, [number]>("SELECT COUNT(*) AS c FROM cdn_endpoints WHERE origin_profile_id = ?")
    .get(exitProfileId);
  return (ep?.c ?? 0) > 0;
}

function hadDeliveryDomainBefore(existing: CdnFallbackEndpoint | undefined | null): boolean {
  if (!existing) return false;
  return Boolean(cdnDeliveryDomainResolved(existing));
}

function ensureCdnHostIdentity(
  db: Database,
  pairId: number,
  exitProfileId: number,
  cf: CdnFallbackEndpoint,
  existing: CdnFallbackEndpoint | undefined | null,
): CdnFallbackEndpoint {
  let next = { ...cf };
  const assignIdentity = !existing?.enabled || !hadDeliveryDomainBefore(existing);
  const needsScoped =
    assignIdentity && exitHasOtherCdnConsumers(db, exitProfileId, pairId);

  if (assignIdentity && needsScoped) {
    const defaultService = `xray-cdn-p${pairId}`;
    const explicitService =
      existing?.serviceName &&
      existing.serviceName !== "xray-cdn" &&
      existing.serviceName.startsWith("xray-cdn-p");
    if (!explicitService) {
      next = { ...next, serviceName: defaultService, scopedHostFiles: true };
    } else if (next.scopedHostFiles !== true) {
      next = { ...next, scopedHostFiles: true };
    }
    const explicitPort =
      existing?.xrayCdnListenPort != null && existing.xrayCdnListenPort !== 20443;
    if (!explicitPort && (next.xrayCdnListenPort === 20443 || next.xrayCdnListenPort == null)) {
      next = { ...next, xrayCdnListenPort: allocateCdnListenPortIfNeeded(db, exitProfileId, pairId) };
    }
  }

  if (!assignIdentity) {
    next = {
      ...next,
      serviceName: existing!.serviceName,
      xrayCdnListenPort: existing!.xrayCdnListenPort,
      scopedHostFiles: existing!.scopedHostFiles,
      nginxConfName: existing!.nginxConfName,
    };
  }

  const domain = cdnDeliveryDomainResolved(next);
  const prevDomain = existing ? normalizeDeliveryDomain(cdnDeliveryDomainResolved(existing) ?? "") : "";
  const domainChanged = domain && prevDomain && domain !== prevDomain;
  if (domain && !next.skipNginxOrigin && (assignIdentity || domainChanged)) {
    next = {
      ...next,
      nginxConfName: resolveNginxConfNameForPair(db, exitProfileId, domain, pairId, next, existing ?? undefined),
    };
  }
  return next;
}

export type ApplyCdnFallbackResult = {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  secretsGenerated: boolean;
  secretsPersisted: boolean;
};

export type ApplyCdnFallbackInput = {
  db: Database;
  relayPairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  patch?: Partial<CdnFallbackEndpoint> | null;
  /** When joining a shared domain, copy edge token + lockdown from owner. */
  ownerSecrets?: Pick<RelayPairSecrets, "cdnEdgeTokenHex">;
  ownerFallback?: Pick<CdnFallbackEndpoint, "provider" | "originLockdown">;
};

export function prepareCdnFallbackForWrite(input: ApplyCdnFallbackInput): {
  cdnFallback: CdnFallbackEndpoint | undefined;
  secrets: RelayPairSecrets;
  generated: boolean;
  edgeTokenCopied: boolean;
} {
  const existingRaw = input.config.cdnFallback;
  const merged = mergeCdnFallbackPatch(existingRaw, input.patch);
  if (!merged?.enabled) {
    return { cdnFallback: merged, secrets: input.secrets, generated: false, edgeTokenCopied: false };
  }

  const domainRes = validateDeliveryDomainForWrite(merged.deliveryDomain ?? "");
  if (!domainRes.ok) {
    throw new CdnValidationError(domainRes.error);
  }
  const pathRes = validateCdnXhttpPathForWrite(merged.xhttpPath);
  if (!pathRes.ok) {
    throw new CdnValidationError(pathRes.error);
  }

  let cf = cdnFallbackEndpointSchema.parse({
    ...merged,
    deliveryDomain: domainRes.domain,
    xhttpPath: pathRes.path,
  });

  const existingDomain = existingRaw?.enabled
    ? normalizeDeliveryDomain(cdnDeliveryDomainResolved(existingRaw) ?? "")
    : "";
  const domainUnchanged = domainRes.domain === existingDomain;
  const pathUnchanged = pathRes.path === (existingRaw?.xhttpPath ?? pathRes.path);
  const skipNginxWriter =
    Boolean(existingRaw?.skipNginxOrigin) ||
    (input.patch && "skipNginxOrigin" in input.patch && Boolean(input.patch.skipNginxOrigin));
  const skipNginxDomainOrPathChange =
    skipNginxWriter &&
    input.patch != null &&
    (("deliveryDomain" in input.patch &&
      normalizeDeliveryDomain(String(input.patch.deliveryDomain ?? "")) !== existingDomain) ||
      ("xhttpPath" in input.patch && input.patch.xhttpPath !== existingRaw?.xhttpPath));

  if (!(domainUnchanged && pathUnchanged && !skipNginxDomainOrPathChange)) {
    validateCdnShareOnWrite({
      db: input.db,
      relayPairId: input.relayPairId,
      exitProfileId: input.exitProfileId,
      entryProfileId: input.entryProfileId,
      deliveryDomain: domainRes.domain,
      xhttpPath: pathRes.path,
      skipNginxOrigin: Boolean(cf.skipNginxOrigin),
    });
  }

  const peers = embeddedPairsOnExitDomain(input.db, input.exitProfileId, domainRes.domain).filter(
    (p) => p.relayPairId !== input.relayPairId && !p.skipNginxOrigin,
  );
  const joiningShared =
    peers.length > 0 && (!hadDeliveryDomainBefore(existingRaw) || domainRes.domain !== existingDomain);
  const leavingSharedForFresh =
    existingDomain !== "" && domainRes.domain !== existingDomain && peers.length === 0;
  if (joiningShared) {
    const owner = peers[0]!;
    cf = {
      ...cf,
      provider: owner.cdnFallback.provider,
      originLockdown: owner.cdnFallback.originLockdown,
    };
    if (input.ownerFallback) {
      cf = { ...cf, ...input.ownerFallback };
    }
  } else if (input.ownerFallback) {
    cf = { ...cf, ...input.ownerFallback };
  }

  cf = ensureCdnHostIdentity(input.db, input.relayPairId, input.exitProfileId, cf, existingRaw ?? null);

  let secrets = input.secrets;
  let edgeTokenCopied = false;
  if (joiningShared && input.ownerSecrets?.cdnEdgeTokenHex) {
    secrets = {
      ...secrets,
      cdnEdgeTokenHex: input.ownerSecrets.cdnEdgeTokenHex,
      cdnTier6VlessUuid: backboneVlessUuidFromSyncKey(`${secrets.subscriptionSyncKey}:cdn-tier6`),
    };
    edgeTokenCopied = secrets.cdnEdgeTokenHex !== input.secrets.cdnEdgeTokenHex;
  } else if (leavingSharedForFresh) {
    const { cdnTier6VlessUuid: _tier, cdnEdgeTokenHex: _edge, ...restSecrets } = secrets;
    secrets = restSecrets;
  }

  const generatedSecrets = ensureCdnFallbackSecrets(secrets);
  return {
    cdnFallback: cf,
    secrets: generatedSecrets.secrets,
    generated: generatedSecrets.generated,
    edgeTokenCopied,
  };
}

export function applyCdnFallbackPatchToRelayPair(input: ApplyCdnFallbackInput): ApplyCdnFallbackResult {
  const { cdnFallback, secrets, generated, edgeTokenCopied } = prepareCdnFallbackForWrite(input);
  const config: RelayPairConfig = {
    ...input.config,
    ...(cdnFallback !== undefined ? { cdnFallback } : {}),
  };
  return {
    config,
    secrets,
    secretsGenerated: generated,
    secretsPersisted: generated || edgeTokenCopied,
  };
}

export function defaultXhttpPathForNewPair(): string {
  const hex = crypto.getRandomValues(new Uint8Array(4));
  const suffix = Buffer.from(hex).toString("hex");
  return normalizeCdnXhttpPath(`/assets/v2/${suffix}`);
}