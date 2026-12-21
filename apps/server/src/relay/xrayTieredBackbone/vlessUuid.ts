import { createHash } from "node:crypto";

/** Stable VLESS UUID for backbone user from subscription sync key (no secrets in repo tests). */
export function backboneVlessUuidFromSyncKey(syncKey: string): string {
  const hex = createHash("sha256").update(`vpnmgr-backbone-vless-v1:${syncKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}