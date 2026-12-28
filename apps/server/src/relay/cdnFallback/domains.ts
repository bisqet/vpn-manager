import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { getCdnEndpointRow } from "../../cdnEndpoints/db";
import { rowToCdnFallbackShape } from "../../cdnEndpoints/schema";
import { relayPairConfigSchema } from "../types";
import {
  activeCdnFallback,
  cdnDeliveryDomainResolved,
  type CdnFallbackEndpoint,
} from "./schema";
import { normalizeDeliveryDomain, pathsConflict, validateCdnXhttpPathForWrite } from "./validation";

export type EmbeddedCdnPairRef = {
  relayPairId: number;
  entryProfileId: number;
  exitProfileId: number;
  cdnFallback: CdnFallbackEndpoint;
  skipNginxOrigin: boolean;
};

export type CdnDomainInventoryEntry = {
  domain: string;
  originProfileId: number;
  originLabel: string;
  provider: string;
  usedPaths: string[];
  skipNginxOrigin: boolean;
  fromCdnEndpoint: boolean;
  cdnEndpointId?: number;
  ownerRelayPairId?: number;
};

function loadVpnLabel(db: Database, profileId: number): string {
  const row = db
    .query<{ label: string }, [number]>("SELECT label FROM vpn_profiles WHERE id = ?")
    .get(profileId);
  return row?.label ?? `profile-${profileId}`;
}

export function listCdnDomainInventory(db: Database): CdnDomainInventoryEntry[] {
  const entries = new Map<string, CdnDomainInventoryEntry>();

  const pairRows = db
    .query<{ id: number; entry_profile_id: number; exit_profile_id: number; config_json: string }, []>(
      "SELECT id, entry_profile_id, exit_profile_id, config_json FROM relay_pairs",
    )
    .all();
  for (const row of pairRows) {
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    if (config.cdnEndpointId != null && config.cdnEndpointId > 0) continue;
    const cf = activeCdnFallback(config);
    if (!cf) continue;
    const domain = normalizeDeliveryDomain(cdnDeliveryDomainResolved(cf)!)!;
    const key = `${row.exit_profile_id}:${domain}`;
    const existing = entries.get(key);
    const path = cf.xhttpPath;
    if (existing) {
      if (!existing.usedPaths.includes(path)) existing.usedPaths.push(path);
      if (!existing.skipNginxOrigin && cf.skipNginxOrigin) existing.skipNginxOrigin = true;
    } else {
      entries.set(key, {
        domain,
        originProfileId: row.exit_profile_id,
        originLabel: loadVpnLabel(db, row.exit_profile_id),
        provider: cf.provider,
        usedPaths: [path],
        skipNginxOrigin: Boolean(cf.skipNginxOrigin),
        fromCdnEndpoint: false,
        ownerRelayPairId: row.id,
      });
    }
  }

  const endpointRows = db
    .query<
      {
        id: number;
        origin_profile_id: number;
        delivery_domain: string;
        provider: string;
        xhttp_path: string;
      },
      []
    >("SELECT id, origin_profile_id, delivery_domain, provider, xhttp_path FROM cdn_endpoints")
    .all();
  for (const ep of endpointRows) {
    const domain = ep.delivery_domain.trim().toLowerCase();
    const key = `${ep.origin_profile_id}:${domain}`;
    if (entries.has(key)) continue;
    entries.set(key, {
      domain,
      originProfileId: ep.origin_profile_id,
      originLabel: loadVpnLabel(db, ep.origin_profile_id),
      provider: ep.provider,
      usedPaths: [ep.xhttp_path],
      skipNginxOrigin: true,
      fromCdnEndpoint: true,
      cdnEndpointId: ep.id,
    });
  }

  return [...entries.values()];
}

export function embeddedCdnPairsOnExit(db: Database, exitProfileId: number): EmbeddedCdnPairRef[] {
  const out: EmbeddedCdnPairRef[] = [];
  const rows = db
    .query<{ id: number; entry_profile_id: number; exit_profile_id: number; config_json: string }, [number]>(
      "SELECT id, entry_profile_id, exit_profile_id, config_json FROM relay_pairs WHERE exit_profile_id = ?",
    )
    .all(exitProfileId);
  for (const row of rows) {
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    if (config.cdnEndpointId != null && config.cdnEndpointId > 0) continue;
    const cf = activeCdnFallback(config);
    if (!cf) continue;
    out.push({
      relayPairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      cdnFallback: cf,
      skipNginxOrigin: Boolean(cf.skipNginxOrigin),
    });
  }
  return out;
}

export function embeddedPairsOnExitDomain(
  db: Database,
  exitProfileId: number,
  domain: string,
): EmbeddedCdnPairRef[] {
  const norm = normalizeDeliveryDomain(domain);
  if (!norm) return [];
  return embeddedCdnPairsOnExit(db, exitProfileId).filter(
    (p) => cdnDeliveryDomainResolved(p.cdnFallback)?.toLowerCase() === norm,
  );
}

export function suggestFreshCdnXhttpPath(existingPaths: string[]): string {
  for (let i = 0; i < 32; i++) {
    const hex = randomBytes(4).toString("hex");
    const candidate = `/assets/v2/${hex}`;
    if (!existingPaths.some((p) => pathsConflict(p, candidate))) {
      return candidate;
    }
  }
  return `/assets/v2/${randomBytes(8).toString("hex")}`;
}

export class CdnDomainConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "CdnDomainConflictError";
  }
}

export type CdnShareValidationInput = {
  db: Database;
  relayPairId: number | null;
  exitProfileId: number;
  entryProfileId: number;
  deliveryDomain: string;
  xhttpPath: string;
  skipNginxOrigin: boolean;
};

export function validateCdnShareOnWrite(input: CdnShareValidationInput): void {
  const domain = normalizeDeliveryDomain(input.deliveryDomain);
  if (!domain) return;

  const pathRes = validateCdnXhttpPathForWrite(input.xhttpPath);
  if (!pathRes.ok) {
    throw new CdnDomainConflictError(pathRes.error);
  }
  const path = pathRes.path;

  const inventory = listCdnDomainInventory(input.db);
  const onOtherOrigin = inventory.find(
    (e) => e.domain === domain && e.originProfileId !== input.exitProfileId,
  );
  if (onOtherOrigin) {
    throw new CdnDomainConflictError(
      `Delivery domain ${domain} is already used on ${onOtherOrigin.originLabel} (another origin server)`,
    );
  }

  const endpointOnExit = inventory.find(
    (e) =>
      e.domain === domain &&
      e.originProfileId === input.exitProfileId &&
      e.fromCdnEndpoint &&
      (input.relayPairId == null || e.cdnEndpointId != null),
  );
  if (input.skipNginxOrigin) {
    return;
  }

  if (endpointOnExit) {
    throw new CdnDomainConflictError(
      `Delivery domain ${domain} belongs to a dedicated CDN endpoint; reuse that endpoint instead of embedded nginx`,
    );
  }

  const peers = embeddedPairsOnExitDomain(input.db, input.exitProfileId, domain).filter(
    (p) => p.relayPairId !== input.relayPairId,
  );

  for (const peer of peers) {
    if (peer.skipNginxOrigin && !input.skipNginxOrigin) {
      throw new CdnDomainConflictError(
        `Delivery domain ${domain} is already configured with manually managed nginx on this exit`,
      );
    }
    if (pathsConflict(peer.cdnFallback.xhttpPath, path)) {
      throw new CdnDomainConflictError(
        `XHTTP path ${path} conflicts with another route (${peer.cdnFallback.xhttpPath}) on ${domain}`,
      );
    }
  }
}

export function nginxConfNameForDomain(domain: string): string {
  const slug = domain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `vpn-manager-cdn-${slug || "origin"}.conf`;
}

export function embeddedManagedCdnPairsOnExitDomain(
  db: Database,
  exitProfileId: number,
  domain: string,
): EmbeddedCdnPairRef[] {
  const norm = normalizeDeliveryDomain(domain);
  if (!norm) return [];
  const out: EmbeddedCdnPairRef[] = [];
  const rows = db
    .query<
      { id: number; entry_profile_id: number; exit_profile_id: number; config_json: string; apply_status: string },
      [number]
    >("SELECT id, entry_profile_id, exit_profile_id, config_json, apply_status FROM relay_pairs WHERE exit_profile_id = ?")
    .all(exitProfileId);
  for (const row of rows) {
    if (row.apply_status === "removed") continue;
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    if (config.cdnEndpointId != null && config.cdnEndpointId > 0) continue;
    const cf = activeCdnFallback(config);
    if (!cf || cf.skipNginxOrigin) continue;
    if (cdnDeliveryDomainResolved(cf)?.toLowerCase() !== norm) continue;
    out.push({
      relayPairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      cdnFallback: cf,
      skipNginxOrigin: false,
    });
  }
  return out;
}

export function resolveNginxConfNameForPair(
  db: Database,
  exitProfileId: number,
  domain: string,
  pairId: number,
  cf: CdnFallbackEndpoint,
  existing?: CdnFallbackEndpoint,
): string {
  if (cf.skipNginxOrigin) return cf.nginxConfName;
  if (existing?.nginxConfName && existing.nginxConfName !== "vpn-manager-cdn-origin.conf") {
    const prevDomain = normalizeDeliveryDomain(cdnDeliveryDomainResolved(existing) ?? "");
    if (prevDomain === normalizeDeliveryDomain(domain)) {
      return existing.nginxConfName;
    }
  }
  const peers = embeddedPairsOnExitDomain(db, exitProfileId, domain).filter(
    (p) => p.relayPairId !== pairId && !p.skipNginxOrigin,
  );
  if (peers.length > 0) {
    return peers[0]!.cdnFallback.nginxConfName;
  }
  const othersOnExit = embeddedCdnPairsOnExit(db, exitProfileId).filter(
    (p) => p.relayPairId !== pairId && !p.skipNginxOrigin,
  );
  const anyUsesOrigin = othersOnExit.some((p) => p.cdnFallback.nginxConfName === "vpn-manager-cdn-origin.conf");
  if (anyUsesOrigin) {
    const slug =
      domain
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "origin";
    const hash = createHash("sha256").update(domain.toLowerCase()).digest("hex").slice(0, 6);
    return `vpn-manager-cdn-${slug}-${hash}.conf`;
  }
  return "vpn-manager-cdn-origin.conf";
}

export function cdnEndpointShapeForAttach(db: Database, cdnEndpointId: number): CdnFallbackEndpoint | null {
  const row = getCdnEndpointRow(db, cdnEndpointId);
  if (!row) return null;
  return rowToCdnFallbackShape(row);
}