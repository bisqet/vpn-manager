import { createHash } from "node:crypto";

/** Localhost-only (127.0.0.1) stats API ports for managed relay engines. */
export const RELAY_STATS_PORTS = {
  hy2: 19901,
  hy2b: 19902,
  xrayExit: 19911,
  singboxTuic: 19921,
  singboxVision: 19922,
  singboxEntryFast: 19923,
  singboxTuicV2ray: 19931,
  singboxVisionV2ray: 19932,
  singboxEntryFastV2ray: 19933,
} as const;

/** Localhost stats API ports for entry terminator sidecars (early_terminate). */
export const RELAY_ENTRY_STATS_PORTS = {
  hy2: 20101,
  hy2b: 20102,
  tuic: 20103,
  vision: 20104,
  xray: 20105,
} as const;

/** Derive a deterministic localhost stats API port for an xray-cdn instance from its listen port. */
export function xrayCdnStatsPort(listenPort: number): number {
  const candidate = listenPort + 1000;
  if (candidate >= 1024 && candidate <= 65000) {
    return candidate;
  }
  return 19912;
}

/** Deterministic per-pair localhost stats API secret derived from encrypted subscriptionSyncKey. */
export function deriveRelayStatsSecret(syncKey: string): string {
  return createHash("sha256")
    .update(`${syncKey}:relay-stats-v1`)
    .digest("base64url")
    .slice(0, 32);
}
