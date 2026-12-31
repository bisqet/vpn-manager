import type { RelayPairConfig } from "../types";
import {
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "../xrayTieredBackbone/constants";
import type { PairAllocatedPorts } from "../types";

export function conversionReusesLegacyTier2Vhost(config: RelayPairConfig): boolean {
  return config.legacyConversion?.reuseLegacyTier2Vhost === true;
}

/** Isolated backbone may use tier2 only after legacy units are retired (state done). */
export function conversionTier2LadderEnabled(config: RelayPairConfig): boolean {
  if (!conversionReusesLegacyTier2Vhost(config)) return true;
  return config.legacyConversion?.state === "done";
}

export function applyLegacyTier2PortPins(allocated: PairAllocatedPorts): PairAllocatedPorts {
  const entry = { ...allocated.entry };
  const exit = { ...allocated.exit };
  const pin = (
    bucket: typeof entry,
    purpose: string,
    port: number,
    protocol: "tcp" | "udp",
    bindScope: "public" | "loopback",
  ) => {
    const prev = bucket[purpose];
    bucket[purpose] = {
      port,
      protocol,
      bindScope,
      purpose,
      ...(prev ? {} : {}),
    };
  };
  pin(entry, "bb_tier2_xhttp_tls", TIER2_XHTTP_TLS_PORT, "tcp", "public");
  pin(exit, "bb_tier2_xhttp_tls", TIER2_XHTTP_TLS_PORT, "tcp", "public");
  pin(entry, "bb_tier2_xhttp_internal", TIER2_XHTTP_INTERNAL_PORT, "tcp", "loopback");
  pin(exit, "bb_tier2_xhttp_internal", TIER2_XHTTP_INTERNAL_PORT, "tcp", "loopback");
  return { ...allocated, entry, exit };
}

export function exitApplyPlanTouchesNginx(files: Iterable<string>): boolean {
  for (const p of files) {
    if (p.includes("nginx") && p.endsWith(".conf")) return true;
    if (p.includes("systemctl reload nginx")) return true;
  }
  return false;
}