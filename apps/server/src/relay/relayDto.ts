import type { RelayAdoptionState, RelayPairConfig } from "./types";

/** Strip credentials and secret-bearing structures before API responses. */
export function redactRelayConfigForApi(config: RelayPairConfig): RelayPairConfig {
  if (!config.adoption) return config;
  const adoption: RelayAdoptionState = { ...config.adoption };
  delete adoption.subsUsersJsonSnapshot;
  return { ...config, adoption };
}