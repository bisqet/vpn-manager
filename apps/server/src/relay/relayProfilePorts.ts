import { subscriptionUsesIsolatedPorts } from "./legacyConversion/conversionConfig";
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