import type { Database } from "bun:sqlite";
import { activeCdnFallback, type CdnFallbackEndpoint } from "../relay/cdnFallback/schema";
import { relayPairConfigSchema, type RelayPairConfig, type RelayPairSecrets } from "../relay/types";
import { endpointSecretsForRelay, getCdnEndpointRow } from "./db";
import { rowToCdnFallbackShape } from "./schema";

export function withEffectiveCdnConfig(db: Database, config: RelayPairConfig): RelayPairConfig {
  const cf = effectiveCdnFallback(db, config);
  if (!cf) return config;
  return relayPairConfigSchema.parse({ ...config, cdnFallback: cf });
}

export function effectiveCdnFallback(db: Database, config: RelayPairConfig): CdnFallbackEndpoint | null {
  const endpointId = config.cdnEndpointId;
  if (endpointId != null && endpointId > 0) {
    const row = getCdnEndpointRow(db, endpointId);
    if (row) {
      return rowToCdnFallbackShape(row);
    }
  }
  return activeCdnFallback(config);
}

export function effectiveCdnSecrets(
  db: Database,
  config: RelayPairConfig,
  pairSecrets: RelayPairSecrets,
): RelayPairSecrets {
  const endpointId = config.cdnEndpointId;
  if (endpointId != null && endpointId > 0) {
    const row = getCdnEndpointRow(db, endpointId);
    if (row) {
      const fromEndpoint = endpointSecretsForRelay(row);
      return { ...pairSecrets, ...fromEndpoint };
    }
  }
  return pairSecrets;
}