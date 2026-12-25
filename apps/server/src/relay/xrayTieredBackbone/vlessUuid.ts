import { createHash } from "node:crypto";
import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelayPairSecrets } from "../types";

/** Stable VLESS UUID for backbone user from subscription sync key (no secrets in repo tests). */
export function backboneVlessUuidFromSyncKey(syncKey: string): string {
  const hex = createHash("sha256").update(`vpnmgr-backbone-vless-v1:${syncKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * VLESS id for tier6-cdn outbound on entry — must match the dedicated client on exit xray-cdn inbound.
 * Uses the configured CDN edge token when present (stable across re-renders); never a one-off random uuid.
 */
export function backboneTier6CdnVlessUuid(secrets: RelayPairSecrets): string {
  const edge = secrets.cdnEdgeTokenHex?.trim();
  if (edge) {
    return normalizeVlessUuid(edge);
  }
  return backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
}