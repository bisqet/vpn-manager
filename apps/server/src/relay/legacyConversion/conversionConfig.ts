import type { PairAllocatedPorts, RelayPairConfig } from "../types";
import type { LegacyConversionState } from "./schema";

/** Isolated stack apply/render uses pending allocation until subscription switch promotes it. */
export function withIsolatedAllocationForApply(config: RelayPairConfig): RelayPairConfig {
  if (config.allocatedPorts) return config;
  const pending = config.legacyConversion?.pendingAllocatedPorts;
  if (!pending) return config;
  return { ...config, shareBackbone: true, allocatedPorts: pending };
}

/** Unified subscription keeps legacy listener ports until switch (state switched or done). */
export function subscriptionUsesIsolatedPorts(config: RelayPairConfig | undefined): boolean {
  if (!config) return false;
  const conv = config.legacyConversion;
  if (!conv) return Boolean(config.allocatedPorts);
  if (conv.state === "switched" || conv.state === "done") {
    return Boolean(config.allocatedPorts);
  }
  return false;
}

export function assertConversionState(
  config: RelayPairConfig,
  allowed: LegacyConversionState[],
  action: string,
): void {
  const state = config.legacyConversion?.state;
  if (!state || !allowed.includes(state)) {
    throw new Error(`conversion ${action} not allowed in state ${state ?? "none"}`);
  }
}

export function mergeConfigAfterStageApply(
  freshFromDb: RelayPairConfig,
  patch: { stagedAt: string; stageBackupStamp?: string | null },
): RelayPairConfig {
  const conv = freshFromDb.legacyConversion;
  if (!conv?.pendingAllocatedPorts) {
    throw new Error("stage apply finished but conversion pending allocation is missing");
  }
  const { allocatedPorts: _ignored, ...base } = freshFromDb;
  return {
    ...base,
    legacyConversion: {
      ...conv,
      state: "staged",
      stagedAt: patch.stagedAt,
      stageBackupStamp: patch.stageBackupStamp ?? conv.stageBackupStamp,
      pendingAllocatedPorts: conv.pendingAllocatedPorts,
    },
  };
}

export function promotePendingAllocationOnSwitch(
  config: RelayPairConfig,
): { config: RelayPairConfig; allocated: PairAllocatedPorts } {
  const pending = config.legacyConversion?.pendingAllocatedPorts;
  if (!pending) {
    throw new Error("missing pendingAllocatedPorts for subscription switch");
  }
  const { pendingAllocatedPorts: _drop, ...convRest } = config.legacyConversion!;
  return {
    allocated: pending,
    config: {
      ...config,
      allocatedPorts: pending,
      legacyConversion: {
        ...convRest,
        state: "switched",
      },
    },
  };
}