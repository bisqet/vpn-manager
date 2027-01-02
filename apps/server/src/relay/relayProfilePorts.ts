import { subscriptionUsesIsolatedPorts } from "./legacyConversion/conversionConfig";
import { isIsolatedRelayPair } from "./isolatedRelay";
import { configWithSyncedRatholePorts, type RelayRenderContext } from "./relayRenderContext";
import type { RelayPairConfig } from "./types";

/** Default client-side listener ports for relay protocol profiles (entry host). */
export const HY2_PORT = 25443;
export const HY2B_PORT = 16443;
export const TUIC_PORT = 15831;
export const VISION_PORT = 9443;
export const XHTTP_H3_PORT = 17443;
export const XHTTP_SELFSTEAL_PORT = 12043;
export const XHTTP_REALITY_PORT = 2053;
export const TCP_REALITY_PORT = 51468;
export const AWG_PORT = 14723;

/** Entry client port from allocation when present, else legacy default. */
export function clientEntryPort(
  config: RelayPairConfig | undefined,
  purpose: string,
  legacy: number,
): number {
  if (!subscriptionUsesIsolatedPorts(config)) {
    return legacy;
  }
  const allocated = config?.allocatedPorts?.entry?.[purpose]?.port;
  return allocated ?? legacy;
}

/** Rathole server UDP bind on entry for hy2 (synced allocation when isolated). */
export function hy2EntryRatholePort(
  config: RelayPairConfig,
  renderCtx?: RelayRenderContext | null,
): number {
  if (renderCtx && isIsolatedRelayPair(config)) {
    const synced = configWithSyncedRatholePorts(renderCtx, config);
    const hy2 = synced.ratholeServices?.find((s) => s.name === "hy2");
    if (hy2) return hy2.entryBindPort;
  }
  return clientEntryPort(config, "hy2", HY2_PORT);
}

/** Hysteria listen port on exit for hy2 (synced allocation when isolated). */
export function exitHy2ListenPort(config: RelayPairConfig, renderCtx?: RelayRenderContext | null): number {
  if (renderCtx && isIsolatedRelayPair(config)) {
    const synced = configWithSyncedRatholePorts(renderCtx, config);
    const hy2 = synced.ratholeServices?.find((s) => s.name === "hy2");
    if (hy2) return hy2.exitLocalPort;
  }
  return config.allocatedPorts?.exit?.hy2?.port ?? 443;
}