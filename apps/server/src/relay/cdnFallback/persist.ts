import type { Database } from "bun:sqlite";
import { findNextFreePort, getProtectedPortsForProfile, loadUsedPortKeys } from "../portAllocator";
import { xrayCdnStatsPort } from "../relayStatsConfig";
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
  cdnDeliveryDomainResolved,
  cdnFallbackEndpointSchema,
  type CdnFallbackEndpoint,
} from "./schema";
import {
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

function allocateCdnListenPortIfNeeded(db: Database, exitProfileId: number, pairId: number): number {
  const existing = db
    .query<{ port: number }, [number, string]>(
      "SELECT port FROM host_port_allocations WHERE relay_pair_id = ? AND purpose = ?",
    )
    .get(pairId, cdnPairPurpose(pairId));
  if (existing?.port) return existing.port;

  const protectedPorts = getProtectedPortsForProfile(db, exitProfileId);
  const usedKeys = loadUsedPortKeys(db, exitProfileId);
  const port = findNextFreePort({
    vpnProfileId: exitProfileId,
    protocol: "tcp",
    basePort: 28_000,
    protectedPorts,
    usedKeys,
  });
  xrayCdnStatsPort(port);
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, ?, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(exitProfileId, pairId, port, cdnPairPurpose(pairId));
  return port;
}

function ensureCdnHostIdentity(
  db: Database,
  pairId: number,
  exitProfileId: number,
  cf: CdnFallbackEndpoint,
): CdnFallbackEndpoint {
  const othersOnExit = embeddedCdnPairsOnExit(db, exitProfileId).filter(
    (p) => p.relayPairId !== pairId && !p.skipNginxOrigin,
  );
  const isSecondOrLater = othersOnExit.length > 0;

  let next = { ...cf };
  if (isSecondOrLater) {
    const desiredService = `xray-cdn-p${pairId}`;
    if (next.serviceName === "xray-cdn" || !next.serviceName?.startsWith("xray-cdn-p")) {
      next = { ...next, serviceName: desiredService };
    }
    if (next.xrayCdnListenPort === 20443 || next.xrayCdnListenPort == null) {
      next = { ...next, xrayCdnListenPort: allocateCdnListenPortIfNeeded(db, exitProfileId, pairId) };
    }
  }

  const domain = cdnDeliveryDomainResolved(next);
  if (domain && !next.skipNginxOrigin) {
    next = { ...next, nginxConfName: resolveNginxConfNameForPair(db, exitProfileId, domain, pairId, next) };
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
} {
  const merged = mergeCdnFallbackPatch(input.config.cdnFallback, input.patch);
  if (!merged?.enabled) {
    return { cdnFallback: merged, secrets: input.secrets, generated: false };
  }

  const domainRes = validateDeliveryDomainForWrite(merged.deliveryDomain ?? "");
  if (!domainRes.ok) {
    throw new CdnDomainConflictError(domainRes.error);
  }
  const pathRes = validateCdnXhttpPathForWrite(merged.xhttpPath);
  if (!pathRes.ok) {
    throw new CdnDomainConflictError(pathRes.error);
  }

  let cf = cdnFallbackEndpointSchema.parse({
    ...merged,
    deliveryDomain: domainRes.domain,
    xhttpPath: pathRes.path,
  });

  validateCdnShareOnWrite({
    db: input.db,
    relayPairId: input.relayPairId,
    exitProfileId: input.exitProfileId,
    entryProfileId: input.entryProfileId,
    deliveryDomain: domainRes.domain,
    xhttpPath: pathRes.path,
    skipNginxOrigin: Boolean(cf.skipNginxOrigin),
  });

  const peers = embeddedPairsOnExitDomain(input.db, input.exitProfileId, domainRes.domain).filter(
    (p) => p.relayPairId !== input.relayPairId && !p.skipNginxOrigin,
  );
  if (peers.length > 0) {
    const owner = peers[0]!;
    cf = {
      ...cf,
      provider: owner.cdnFallback.provider,
      originLockdown: owner.cdnFallback.originLockdown,
    };
  }
  if (input.ownerFallback) {
    cf = { ...cf, ...input.ownerFallback };
  }

  cf = ensureCdnHostIdentity(input.db, input.relayPairId, input.exitProfileId, cf);

  let secrets = input.secrets;
  if (peers.length > 0 && input.ownerSecrets?.cdnEdgeTokenHex) {
    secrets = { ...secrets, cdnEdgeTokenHex: input.ownerSecrets.cdnEdgeTokenHex };
  }
  const ensured = ensureCdnFallbackSecrets(secrets);
  return { cdnFallback: cf, secrets: ensured.secrets, generated: ensured.generated };
}

export function applyCdnFallbackPatchToRelayPair(input: ApplyCdnFallbackInput): ApplyCdnFallbackResult {
  const { cdnFallback, secrets, generated } = prepareCdnFallbackForWrite(input);
  const config: RelayPairConfig = {
    ...input.config,
    ...(cdnFallback !== undefined ? { cdnFallback } : {}),
  };
  return {
    config,
    secrets,
    secretsGenerated: generated,
    secretsPersisted: generated,
  };
}

export function defaultXhttpPathForNewPair(): string {
  const hex = crypto.getRandomValues(new Uint8Array(4));
  const suffix = Buffer.from(hex).toString("hex");
  return normalizeCdnXhttpPath(`/assets/v2/${suffix}`);
}