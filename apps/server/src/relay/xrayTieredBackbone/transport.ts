import type { RelayPairConfig } from "../types";

/** New relay pairs use multiplexed Xray+sing-box tiers instead of rathole Noise-TCP. */
export function usesXrayTieredBackbone(config: RelayPairConfig): boolean {
  if (config.adoption) return false;
  if (config.backboneTransport === "rathole") return false;
  if (
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE === "1" &&
    config.allocatedPorts != null
  ) {
    return true;
  }
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1" || config.relayE2eDockerMode === true) {
    return false;
  }
  return true;
}