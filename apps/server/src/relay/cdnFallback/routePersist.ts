import type { Database } from "bun:sqlite";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relaySecretsCrypto";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { CdnDomainConflictError, embeddedPairsOnExitDomain } from "./domains";
import { CdnValidationError } from "./validation";
import { applyCdnFallbackPatchToRelayPair, prepareCdnFallbackForWrite } from "./persist";
import type { CdnFallbackEndpoint } from "./schema";

export { CdnDomainConflictError, CdnValidationError };

export function stripClientOnlyCdnPatch(
  patch: Partial<CdnFallbackEndpoint> | null | undefined,
): Partial<CdnFallbackEndpoint> | null | undefined {
  if (patch == null || typeof patch !== "object") return patch;
  const { scopedHostFiles: _s, ...rest } = patch as Partial<CdnFallbackEndpoint> & {
    scopedHostFiles?: boolean;
  };
  return rest;
}

export async function loadOwnerEdgeTokenForShare(
  db: Database,
  masterKey: Uint8Array,
  ownerPairId: number,
): Promise<string | undefined> {
  const row = db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(ownerPairId);
  if (!row?.secrets_ciphertext || !row.secrets_nonce) return undefined;
  const secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
  return secrets.cdnEdgeTokenHex?.trim() || undefined;
}

export async function prepareCdnFallbackForRoute(
  db: Database,
  masterKey: Uint8Array,
  input: {
    relayPairId: number;
    entryProfileId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    secrets: RelayPairSecrets;
    patch?: Partial<CdnFallbackEndpoint> | null;
  },
): Promise<ReturnType<typeof prepareCdnFallbackForWrite>> {
  const domain =
    input.patch && typeof input.patch === "object" && input.patch.deliveryDomain
      ? input.patch.deliveryDomain
      : input.config.cdnFallback?.deliveryDomain;
  const peers =
    domain && input.patch !== undefined
      ? embeddedPairsOnExitDomain(db, input.exitProfileId, domain).filter(
          (p) => p.relayPairId !== input.relayPairId && !p.skipNginxOrigin,
        )
      : [];
  const owner = peers[0];
  const ownerSecrets =
    owner != null
      ? { cdnEdgeTokenHex: await loadOwnerEdgeTokenForShare(db, masterKey, owner.relayPairId) }
      : undefined;

  return prepareCdnFallbackForWrite({
    db,
    relayPairId: input.relayPairId,
    entryProfileId: input.entryProfileId,
    exitProfileId: input.exitProfileId,
    config: input.config,
    secrets: input.secrets,
    patch: input.patch,
    ownerSecrets,
  });
}

async function propagateSharedCdnFieldsToPeers(
  db: Database,
  masterKey: Uint8Array,
  exitProfileId: number,
  domain: string,
  sourcePairId: number,
  fields: Pick<CdnFallbackEndpoint, "provider" | "originLockdown">,
  edgeTokenHex?: string,
): Promise<void> {
  const peers = embeddedPairsOnExitDomain(db, exitProfileId, domain).filter(
    (p) => p.relayPairId !== sourcePairId && !p.skipNginxOrigin,
  );
  for (const peer of peers) {
    const row = db
      .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
        "SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
      )
      .get(peer.relayPairId);
    if (!row) continue;
    const config = JSON.parse(row.config_json) as RelayPairConfig;
    if (!config.cdnFallback?.enabled) continue;
    const nextConfig: RelayPairConfig = {
      ...config,
      cdnFallback: {
        ...config.cdnFallback,
        provider: fields.provider,
        originLockdown: fields.originLockdown,
      },
    };
    let secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
    if (edgeTokenHex) {
      secrets = { ...secrets, cdnEdgeTokenHex: edgeTokenHex };
    }
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(JSON.stringify(nextConfig), enc.ciphertext, enc.nonce, peer.relayPairId);
  }
}

export async function persistRelayPairCdnUpdate(
  db: Database,
  masterKey: Uint8Array,
  input: {
    relayPairId: number;
    entryProfileId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    secrets: RelayPairSecrets;
    patch?: Partial<CdnFallbackEndpoint> | null;
  },
): Promise<{
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  secretsGenerated: boolean;
  wroteSecrets: boolean;
}> {
  const sanitizedPatch = stripClientOnlyCdnPatch(input.patch);
  const prepared = await prepareCdnFallbackForRoute(db, masterKey, {
    ...input,
    patch: sanitizedPatch,
  });
  const config: RelayPairConfig = {
    ...input.config,
    ...(prepared.cdnFallback !== undefined ? { cdnFallback: prepared.cdnFallback } : {}),
  };
  const domain = prepared.cdnFallback?.deliveryDomain;
  const peerCount =
    domain != null
      ? embeddedPairsOnExitDomain(db, input.exitProfileId, domain).filter(
          (p) => p.relayPairId !== input.relayPairId && !p.skipNginxOrigin,
        ).length
      : 0;
  const prevDomain =
    input.config.cdnFallback?.enabled
      ? (input.config.cdnFallback.deliveryDomain?.trim().toLowerCase() ?? "")
      : "";
  const domainUnchanged = Boolean(domain && prevDomain === domain);
  const sharingUpdate = peerCount > 0 && sanitizedPatch != null && domainUnchanged;
  if (sharingUpdate && prepared.cdnFallback?.enabled && domain) {
    await propagateSharedCdnFieldsToPeers(
      db,
      masterKey,
      input.exitProfileId,
      domain,
      input.relayPairId,
      {
        provider: prepared.cdnFallback.provider,
        originLockdown: prepared.cdnFallback.originLockdown,
      },
      prepared.secrets.cdnEdgeTokenHex,
    );
  }
  return {
    config,
    secrets: prepared.secrets,
    secretsGenerated: prepared.generated,
    wroteSecrets: prepared.generated || prepared.edgeTokenCopied,
  };
}

export async function writeRelayPairConfigAndSecrets(
  db: Database,
  masterKey: Uint8Array,
  relayPairId: number,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Promise<void> {
  const enc = await encryptRelaySecrets(masterKey, secrets);
  db.query(
    `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(JSON.stringify(config), enc.ciphertext, enc.nonce, relayPairId);
}

export async function writeRelayPairConfigOnly(
  db: Database,
  relayPairId: number,
  config: RelayPairConfig,
): Promise<void> {
  db.query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`).run(
    JSON.stringify(config),
    relayPairId,
  );
}