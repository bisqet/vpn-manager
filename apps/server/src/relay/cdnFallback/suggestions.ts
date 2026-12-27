import type { Database } from "bun:sqlite";
import { getCdnEndpointRow, listCdnEndpointRows } from "../../cdnEndpoints/db";
import { rowToCdnFallbackShape } from "../../cdnEndpoints/schema";
import { relayPairConfigSchema } from "../types";
import { cdnProviderDisplayLabel } from "./labels";
import {
  activeCdnFallback,
  cdnDeliveryDomainResolved,
} from "./schema";
import {
  embeddedPairsOnExitDomain,
  listCdnDomainInventory,
  suggestFreshCdnXhttpPath,
} from "./domains";

export type CdnDomainSuggestionDto = {
  domain: string;
  provider: string;
  providerLabel: string;
  usedPaths: string[];
  suggestedPath: string;
  shareable: boolean;
  reason?: string;
  cdnEndpointId?: number;
};

export type CdnDomainsQueryResponse = {
  exitProfileId: number;
  entryProfileId: number;
  domainsOnExit: CdnDomainSuggestionDto[];
  domainsOnOtherOrigins: Array<{ domain: string; originLabel: string }>;
  existingRelayPairId?: number;
  existingShared?: {
    relayPairId: number;
    chainIds: number[];
    deliveryDomain: string | null;
    providerLabel: string | null;
  };
};

function chainIdsForEntryExit(db: Database, entryProfileId: number, exitProfileId: number): number[] {
  return db
    .query<{ id: number }, [number, number]>(
      `SELECT c.id FROM chains c
       JOIN chain_hops h0 ON h0.chain_id = c.id AND h0.position = 0 AND h0.vpn_profile_id = ?
       JOIN chain_hops h1 ON h1.chain_id = c.id AND h1.position = 1 AND h1.vpn_profile_id = ?
       WHERE (SELECT COUNT(*) FROM chain_hops hc WHERE hc.chain_id = c.id) = 2`,
    )
    .all(entryProfileId, exitProfileId)
    .map((r) => r.id);
}

export function buildCdnDomainsResponse(
  db: Database,
  exitProfileId: number,
  entryProfileId: number,
): CdnDomainsQueryResponse {
  const inventory = listCdnDomainInventory(db).filter((e) => e.originProfileId === exitProfileId);
  const domainsOnExit: CdnDomainSuggestionDto[] = [];

  const relayPairRow = db
    .query<{ id: number; config_json: string }, [number, number]>(
      "SELECT id, config_json FROM relay_pairs WHERE entry_profile_id = ? AND exit_profile_id = ?",
    )
    .get(entryProfileId, exitProfileId);

  let existingRelayPairId: number | undefined;
  let existingShared: CdnDomainsQueryResponse["existingShared"];

  if (relayPairRow) {
    existingRelayPairId = relayPairRow.id;
    const cfg = relayPairConfigSchema.parse(JSON.parse(relayPairRow.config_json));
    const cf = cfg.cdnEndpointId
      ? getCdnEndpointRow(db, cfg.cdnEndpointId)
      : null;
    const effective =
      cf != null
        ? rowToCdnFallbackShape(cf)
        : activeCdnFallback(cfg);
    if (effective?.enabled) {
      const domain = cdnDeliveryDomainResolved(effective);
      existingShared = {
        relayPairId: relayPairRow.id,
        chainIds: chainIdsForEntryExit(db, entryProfileId, exitProfileId),
        deliveryDomain: domain ?? null,
        providerLabel: cdnProviderDisplayLabel(effective.provider),
      };
    }
  }

  const seenDomains = new Set<string>();
  for (const entry of inventory) {
    if (seenDomains.has(entry.domain)) continue;
    seenDomains.add(entry.domain);

    const usedPaths = [...entry.usedPaths];
    const suggestedPath = suggestFreshCdnXhttpPath(usedPaths);

    if (entry.fromCdnEndpoint) {
      const endpointId = entry.cdnEndpointId!;
      const referenced = db
        .query<{ c: number }, [number]>(
          `SELECT COUNT(*) AS c FROM relay_pairs
           WHERE CAST(json_extract(config_json, '$.cdnEndpointId') AS INTEGER) = ?`,
        )
        .get(endpointId)?.c;
      const unused = (referenced ?? 0) === 0;
      domainsOnExit.push({
        domain: entry.domain,
        provider: entry.provider,
        providerLabel: cdnProviderDisplayLabel(entry.provider),
        usedPaths,
        suggestedPath,
        shareable: unused,
        reason: unused ? undefined : "Dedicated CDN endpoint already attached to a relay pair",
        cdnEndpointId: unused ? endpointId : undefined,
      });
      continue;
    }

    const managedPeers = embeddedPairsOnExitDomain(db, exitProfileId, entry.domain).filter(
      (p) => !p.skipNginxOrigin,
    );
  if (entry.skipNginxOrigin && managedPeers.length === 0) {
      domainsOnExit.push({
        domain: entry.domain,
        provider: entry.provider,
        providerLabel: cdnProviderDisplayLabel(entry.provider),
        usedPaths,
        suggestedPath,
        shareable: false,
        reason: "Domain uses manually managed nginx on this exit",
      });
      continue;
    }

    domainsOnExit.push({
      domain: entry.domain,
      provider: entry.provider,
      providerLabel: cdnProviderDisplayLabel(entry.provider),
      usedPaths,
      suggestedPath,
      shareable: true,
    });
  }

  const endpointOnly = listCdnEndpointRows(db).filter((ep) => ep.origin_profile_id === exitProfileId);
  for (const ep of endpointOnly) {
    const domain = ep.delivery_domain.trim().toLowerCase();
    if (seenDomains.has(domain)) continue;
    const referenced = db
      .query<{ c: number }, [number]>(
        `SELECT COUNT(*) AS c FROM relay_pairs
         WHERE CAST(json_extract(config_json, '$.cdnEndpointId') AS INTEGER) = ?`,
      )
      .get(ep.id)?.c;
    if ((referenced ?? 0) > 0) continue;
    seenDomains.add(domain);
    domainsOnExit.push({
      domain,
      provider: ep.provider,
      providerLabel: cdnProviderDisplayLabel(ep.provider),
      usedPaths: [ep.xhttp_path],
      suggestedPath: suggestFreshCdnXhttpPath([ep.xhttp_path]),
      shareable: true,
      cdnEndpointId: ep.id,
    });
  }

  const domainsOnOtherOrigins = listCdnDomainInventory(db)
    .filter((e) => e.originProfileId !== exitProfileId)
    .map((e) => ({ domain: e.domain, originLabel: e.originLabel }))
    .filter((e, i, arr) => arr.findIndex((x) => x.domain === e.domain && x.originLabel === e.originLabel) === i);

  return {
    exitProfileId,
    entryProfileId,
    domainsOnExit,
    domainsOnOtherOrigins,
    existingRelayPairId,
    existingShared,
  };
}