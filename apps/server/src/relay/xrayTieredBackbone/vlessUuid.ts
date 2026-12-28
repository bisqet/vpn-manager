import { createHash } from "node:crypto";
import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelayPairSecrets } from "../types";

export function backboneVlessUuidFromSyncKey(syncKey: string): string {
  const hex = createHash("sha256").update(`vpnmgr-backbone-vless-v1:${syncKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Dedicated tier5-reverse-in client for ru-hub reverse-path exit (distinct from backbone UUID). */
export function backboneRuExitVlessUuidFromSyncKey(syncKey: string): string {
  return backboneVlessUuidFromSyncKey(`${syncKey}:ru-exit-v1`);
}

/** Stable shadowsocks-2022 backbone password from subscription sync key (16-byte key, base64). */
export function backboneSs2022PasswordFromSyncKey(syncKey: string): string {
  const bytes = createHash("sha256").update(`vpnmgr-backbone-ss2022-v1:${syncKey}`).digest().subarray(0, 16);
  return Buffer.from(bytes).toString("base64");
}

/**
 * VLESS id for tier6-cdn outbound on entry — must match the dedicated client on exit xray-cdn inbound.
 */
export function backboneTier6CdnVlessUuid(secrets: RelayPairSecrets): string {
  const persisted = secrets.cdnTier6VlessUuid?.trim();
  if (persisted) {
    return normalizeVlessUuid(persisted);
  }
  const edge = secrets.cdnEdgeTokenHex?.trim();
  if (edge) {
    return normalizeVlessUuid(edge);
  }
  return backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
}