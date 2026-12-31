import type { RelayPairConfig } from "../types";
import { usesXrayTieredBackbone } from "../xrayTieredBackbone/transport";
import { pairStaysLegacyOnApply } from "../isolatedRelay";
import type { LegacyConversionState } from "./schema";

export function isLegacyTieredPairForConversion(
  config: RelayPairConfig,
  lastApplyAt: string | null,
): boolean {
  return usesXrayTieredBackbone(config) && !config.adoption && pairStaysLegacyOnApply(config, lastApplyAt);
}

export function conversionActive(config: RelayPairConfig): boolean {
  return config.legacyConversion != null;
}

export function conversionBlocksStandardApply(config: RelayPairConfig): boolean {
  const state = config.legacyConversion?.state;
  return state === "committed" || state === "staged" || state === "switched";
}

export function expectedConversionState(
  action: "commit" | "stage" | "switch" | "cleanup" | "rollback",
): LegacyConversionState | null {
  switch (action) {
    case "commit":
      return null;
    case "stage":
      return "committed";
    case "switch":
      return "staged";
    case "cleanup":
      return "switched";
    case "rollback":
      return null;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export const CONVERSION_SOAK_HOURS = 24;

export function cleanupSoakSatisfied(switchedAt: string | undefined, force: boolean, now = Date.now()): boolean {
  if (force) return true;
  if (!switchedAt) return false;
  const switchedMs = Date.parse(switchedAt);
  if (!Number.isFinite(switchedMs)) return false;
  return now - switchedMs >= CONVERSION_SOAK_HOURS * 60 * 60 * 1000;
}