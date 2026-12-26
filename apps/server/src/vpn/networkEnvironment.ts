import { isCensoredCountryCode } from "./censoredCountries";

export const NETWORK_ENVIRONMENT_VALUES = ["auto", "free", "censored"] as const;
export type NetworkEnvironment = (typeof NETWORK_ENVIRONMENT_VALUES)[number];

export const BACKBONE_NETWORK_MODE_VALUES = ["inherit", "auto", "free", "censored"] as const;
export type BackboneNetworkModeOverride = (typeof BACKBONE_NETWORK_MODE_VALUES)[number];

export type EffectiveBackboneNetworkMode = Exclude<BackboneNetworkModeOverride, "inherit">;

export function resolveEffectiveBackboneNetworkMode(
  entryEnv: NetworkEnvironment,
  exitEnv: NetworkEnvironment,
  chainOverride: BackboneNetworkModeOverride,
): EffectiveBackboneNetworkMode {
  if (chainOverride !== "inherit") {
    return chainOverride;
  }
  if (entryEnv === "censored" || exitEnv === "censored") {
    return "censored";
  }
  if (entryEnv === "free" && exitEnv === "free") {
    return "free";
  }
  return "auto";
}

export function inferNetworkEnvironmentFromCountry(countryCode: string | null | undefined): NetworkEnvironment {
  return isCensoredCountryCode(countryCode) ? "censored" : "auto";
}

/** When profile env is `auto` and not user-locked, apply censored assignment from country. */
export function networkEnvironmentAfterCountryDetect(opts: {
  current: NetworkEnvironment;
  userLocked: boolean;
  countryCode: string | null | undefined;
}): NetworkEnvironment {
  if (opts.userLocked) return opts.current;
  if (opts.current !== "auto") return opts.current;
  return inferNetworkEnvironmentFromCountry(opts.countryCode);
}