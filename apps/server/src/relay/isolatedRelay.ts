import type { RelayPairConfig } from "./types";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";

/** Xray-tiered pair with per-pair allocation (excludes legacy global paths). */
export function isTieredIsolatedPair(config: RelayPairConfig): boolean {
  return Boolean(config.allocatedPorts) && usesXrayTieredBackbone(config);
}

/** Pair uses per-pair ports, paths, and systemd names (`config.allocatedPorts`). */
export function isIsolatedRelayPair(config: RelayPairConfig): boolean {
  if (config.relayE2eDockerMode && config.allocatedPorts) {
    return true;
  }
  return Boolean(config.allocatedPorts) && usesXrayTieredBackbone(config);
}

/** Already-applied legacy pairs must not be migrated to isolated allocation on later applies. */
export function pairStaysLegacyOnApply(config: RelayPairConfig, lastApplyAt: string | null): boolean {
  return lastApplyAt != null && !config.allocatedPorts;
}

/** Isolated pairs use the panel unified subscription URL; skip per-pair subs HTTP/sync on hosts. */
export function isolatedSkipsPerPairSubsPipeline(config: RelayPairConfig): boolean {
  if (config.relayE2eDockerMode) {
    return false;
  }
  return isIsolatedRelayPair(config);
}

/** Xray-tiered isolated pairs have no awg-ru dokodemo-door; omit ruexit firewall artifacts. */
export function tieredIsolatedSkipsRuexit(config: RelayPairConfig): boolean {
  return Boolean(config.allocatedPorts) && usesXrayTieredBackbone(config);
}