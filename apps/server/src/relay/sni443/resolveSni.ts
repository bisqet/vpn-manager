import type { Database } from "bun:sqlite";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  DEFAULT_XHTTP_REALITY_SNI,
} from "../relaySidecarAuth";
import type { RelayPairConfig } from "../types";
import type { RelayRenderContext } from "../relayRenderContext";
import type { Sni443TcpProtocol } from "./constants";
import { getPairSniAllocations } from "./hostSni443Db";

function defaultSniForPurpose(purpose: Sni443TcpProtocol): string {
  switch (purpose) {
    case "vision":
      return DEFAULT_VISION_REALITY_SNI;
    case "yahoo":
      return DEFAULT_TCP_REALITY_SNI;
    case "xreality":
      return DEFAULT_XHTTP_REALITY_SNI;
    case "selfsteal":
      return "";
    default: {
      const _exhaustive: never = purpose;
      return _exhaustive;
    }
  }
}

/** When sni443 is disabled, returns undefined so callers keep legacy defaults unchanged. */
export function allocatedRealitySniOptional(
  config: RelayPairConfig,
  purpose: Sni443TcpProtocol,
  ctx?: RelayRenderContext,
  db?: Database,
  pairId?: number,
): string | undefined {
  if (!config.sni443?.enabled) return undefined;
  const fromCtx = ctx && "sni443ByPurpose" in ctx ? ctx.sni443ByPurpose?.[purpose] : undefined;
  if (fromCtx) return fromCtx;
  if (db != null && pairId != null) {
    const row = getPairSniAllocations(db, pairId)[purpose];
    if (row) return row;
  }
  const fromConfig = config.sni443.allocated?.[purpose];
  if (fromConfig) return fromConfig;
  return undefined;
}

/** Legacy SNI on high-port (direct) share links — unchanged when sni443 is enabled. */
export function legacyDirectRealitySni(
  config: RelayPairConfig,
  purpose: Sni443TcpProtocol,
): string {
  if (purpose === "selfsteal") {
    return config.exitAddresses.tlsName?.trim() || "relay.example";
  }
  return defaultSniForPurpose(purpose);
}

export function unionRealityServerNames(legacy: string, allocated?: string | null): string[] {
  const leg = legacy.trim();
  const alloc = allocated?.trim();
  if (alloc && alloc !== leg) return [leg, alloc];
  return [leg];
}

export function effectiveRealitySni(
  config: RelayPairConfig,
  purpose: Sni443TcpProtocol,
  ctx?: RelayRenderContext,
  db?: Database,
  pairId?: number,
): string {
  const allocated = allocatedRealitySniOptional(config, purpose, ctx, db, pairId);
  if (allocated) return allocated;
  if (purpose === "selfsteal") {
    return config.exitAddresses.tlsName?.trim() || "relay.example";
  }
  return defaultSniForPurpose(purpose);
}

export function loadSni443IntoRenderContext(
  db: Database,
  pairId: number,
  config: RelayPairConfig,
  ctx: RelayRenderContext,
): RelayRenderContext {
  if (!config.sni443?.enabled) return ctx;
  const byPurpose = getPairSniAllocations(db, pairId);
  const selfsteal =
    byPurpose.selfsteal ??
    config.exitAddresses.tlsName?.trim() ??
    config.sni443.overrides?.selfsteal;
  return {
    ...ctx,
    sni443ByPurpose: {
      ...byPurpose,
      ...(selfsteal ? { selfsteal } : {}),
    },
  };
}