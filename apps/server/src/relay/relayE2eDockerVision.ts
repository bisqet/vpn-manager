import type { RelayPairConfig } from "./types";

/**
 * Strict docker relay e2e sing-box vision mode (env alone is not enough for prod render).
 * Matches harness usage: `RELAY_E2E_DOCKER_VISION` + `relayE2eDockerMode` on the pair config.
 */
export function relayE2eDockerVisionEnabled(config: RelayPairConfig): boolean {
  return process.env.RELAY_E2E_DOCKER_VISION === "1" && config.relayE2eDockerMode === true;
}