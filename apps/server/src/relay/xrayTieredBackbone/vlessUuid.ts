import { createHash } from "node:crypto";
import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelayPairSecrets } from "../types";

export function backboneVlessUuidFromSyncKey(syncKey: string): string {
  const hex = createHash("sha256").update(`vpnmgr-backbone-vless-v1:${syncKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Stable shadowsocks-2022 backbone password from subscription sync key (16-byte key, base64). */
export function backboneSs2022PasswordFromSyncKey(syncKey: string): string {
  const bytes = createHash("sha256").update(`vpnmgr-backbone-ss2022-v1:${syncKey}`).digest().subarray(0, 16);
  return Buffer.from(bytes).toString("base64");
}

/**
 * VLESS id for tier6-cdn outbound on entry — must match the dedicated client on exit xray-cdn inbound.
 * Uses the configured CDN edge token when present (stable across re-renders); never a one-off random uuid.
 */
export function backboneTier6CdnVlessUuid(
  secrets: RelayPairSecrets,
  opts?: { relayPairId?: number; edgeTokenOwnerPairId?: number },
): string {
  const edge = secrets.cdnEdgeTokenHex?.trim();
  if (
    edge &&
    opts?.relayPairId != null &&
    opts.edgeTokenOwnerPairId != null &&
    opts.edgeTokenOwnerPairId !== opts.relayPairId
  ) {
    return backboneVlessUuidFromSyncKey(`${edge}:cdn-tier6-sharer:${opts.relayPairId}`);
  }
  if (edge) {
    return normalizeVlessUuid(edge);
  }
  return backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey);
}