import type { Database } from "bun:sqlite";
import { effectiveCdnFallback, effectiveCdnSecrets, withEffectiveCdnConfig } from "../cdnEndpoints/effective";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildRelayRenderContext, type RelayRenderContext } from "./relayRenderContext";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { isIsolatedRelayPair } from "./isolatedRelay";
import {
  entryRelayUnitNamesForContext,
  exitRelayUnitNamesForContext,
} from "./relayApplyPaths";
import { PROTECTED_UNITS } from "./relayTeardown";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import type { CdnFallbackEndpoint } from "./cdnFallback/schema";
import { cdnQuotaGuardUnitBase } from "./cdnFallback/hostPaths";
import {
  cdnServiceInUseByOthers,
  otherExitPairHasActiveCdn,
} from "./relayPairStopShared";

const PROTECTED = new Set<string>(PROTECTED_UNITS);

const NEVER_STOP_UNIT_SUBSTRINGS = [
  "nginx",
  "ssh",
  "vpn-manager",
  "mgmt-bridge",
  "mgmt-tunnel",
  "geo-refresh",
  "vpn-fast",
] as const;

function isFirewallUnit(unit: string, ctx?: RelayRenderContext): boolean {
  if (/-fw(-|\.service$)/.test(unit)) return true;
  if (ctx) {
    if (unit === ctx.entry.systemd.entryRelayFw) return true;
    if (unit === ctx.exit.systemd.exitRuexitFw) return true;
  }
  return false;
}

function isNeverStopUnit(unit: string, ctx?: RelayRenderContext): boolean {
  if (isFirewallUnit(unit, ctx)) return true;
  if (PROTECTED.has(unit) && unit !== "xray-cdn.service") return true;
  const lower = unit.toLowerCase();
  for (const frag of NEVER_STOP_UNIT_SUBSTRINGS) {
    if (lower.includes(frag)) return true;
  }
  return false;
}

function sharedBackboneUnits(ctx: RelayRenderContext): Set<string> {
  return new Set([
    ctx.entry.systemd.backbone,
    ctx.entry.systemd.backboneUdpBridge,
    ctx.entry.systemd.backboneWatchdog,
    ctx.exit.systemd.backboneUdpExit,
    ctx.exit.systemd.backboneWatch,
    ctx.exit.systemd.backboneWatchTimer,
    ctx.exit.systemd.backboneXrayExit,
  ]);
}

function legacySharedBackboneUnits(): Set<string> {
  return new Set([
    "vpn-backbone.service",
    "vpn-backbone-udp-bridge.service",
    "vpn-backbone-watchdog.service",
    "vpn-backbone-udp-exit.service",
    "vpn-backbone-watch.service",
    "vpn-backbone-watch.timer",
    "vpn-backbone-xray-exit.service",
  ]);
}

function unitsFromRenderedFiles(files: Record<string, string>): string[] {
  const names: string[] = [];
  for (const path of Object.keys(files)) {
    const match = path.match(/^\/etc\/systemd\/system\/(.+\.(?:service|timer|socket))$/);
    if (match) names.push(match[1]!);
  }
  return names;
}

function uniqueSorted(units: string[]): string[] {
  return [...new Set(units)].sort();
}

function cdnUnitsToPreserve(serviceName: string, cf: CdnFallbackEndpoint): string[] {
  const base = cdnQuotaGuardUnitBase(serviceName, cf);
  return [
    `${serviceName}.service`,
    `${base}.service`,
    `${base}.timer`,
    "cdn-hc-delay.service",
    "cdn-hc-delay-xray.service",
  ];
}

export type RelayStopPlan = {
  entry: string[];
  exit: string[];
  cdnMarkerService: string | null;
  warnings: string[];
};

export type CdnStopDecision = {
  stopCdnService: boolean;
  cdnMarkerService: string | null;
  warnings: string[];
};

export function decideCdnStopBehavior(
  db: Database,
  opts: {
    relayPairId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    cdn: CdnFallbackEndpoint;
  },
): CdnStopDecision {
  const warnings: string[] = [];
  const serviceName = opts.cdn.serviceName.trim();
  if (opts.config.cdnEndpointId != null && opts.config.cdnEndpointId > 0) {
    warnings.push(
      `CDN is bound to a shared endpoint; ${serviceName}.service was left running.`,
    );
    return { stopCdnService: false, cdnMarkerService: null, warnings };
  }
  if (opts.cdn.skipXrayService) {
    warnings.push(`CDN skipXrayService is set; ${serviceName}.service was left running.`);
    return { stopCdnService: false, cdnMarkerService: null, warnings };
  }
  if (
    cdnServiceInUseByOthers(db, {
      relayPairId: opts.relayPairId,
      exitProfileId: opts.exitProfileId,
      serviceName,
    })
  ) {
    warnings.push(
      `CDN service ${serviceName}.service is shared; it was left running for other chains.`,
    );
    return { stopCdnService: false, cdnMarkerService: null, warnings };
  }
  const unit = `${serviceName}.service`;
  if (PROTECTED.has(unit) && serviceName === "xray-cdn" && opts.cdn.skipNginxOrigin) {
    warnings.push(
      "Manual xray-cdn.service is protected; it was left running (skipNginxOrigin).",
    );
    return { stopCdnService: false, cdnMarkerService: null, warnings };
  }
  if (PROTECTED.has(unit) && !opts.cdn.skipNginxOrigin) {
    return { stopCdnService: true, cdnMarkerService: serviceName, warnings };
  }
  return { stopCdnService: true, cdnMarkerService: serviceName, warnings };
}

export async function resolveRelayStopPlan(opts: {
  db: Database;
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  preserveSharedBackbone: boolean;
}): Promise<RelayStopPlan> {
  const config = withEffectiveCdnConfig(opts.db, opts.config);
  const secrets = await ensureRelaySecretsForRender(
    config,
    effectiveCdnSecrets(opts.db, config, opts.secrets),
  );
  const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
    opts.db,
    opts.entryProfileId,
    opts.exitProfileId,
    config,
  );
  void effectiveBackboneMode;

  const renderCtx: RelayRenderContext | undefined = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.pairId,
        entryProfileId: opts.entryProfileId,
        exitProfileId: opts.exitProfileId,
        config,
      })
    : undefined;
  const pairIds = {
    pairId: opts.pairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
  };
  const entryFiles = renderEntryRelayFiles(
    config,
    secrets,
    undefined,
    undefined,
    renderCtx,
    pairIds,
  ).files;
  const exitFiles = renderExitRelayFiles(config, secrets, undefined, renderCtx, pairIds).files;

  let entry = uniqueSorted([
    ...unitsFromRenderedFiles(entryFiles),
    ...entryRelayUnitNamesForContext(renderCtx),
  ]);
  let exit = uniqueSorted([
    ...unitsFromRenderedFiles(exitFiles),
    ...exitRelayUnitNamesForContext(renderCtx, config),
  ]);

  entry = entry.filter((u) => !isNeverStopUnit(u, renderCtx));
  exit = exit.filter((u) => !isNeverStopUnit(u, renderCtx));

  const warnings: string[] = [];
  const cdn = effectiveCdnFallback(opts.db, config);
  let cdnMarkerService: string | null = null;
  let stopCdnService = true;

  if (cdn) {
    const decision = decideCdnStopBehavior(opts.db, {
      relayPairId: opts.pairId,
      exitProfileId: opts.exitProfileId,
      config,
      cdn,
    });
    warnings.push(...decision.warnings);
    stopCdnService = decision.stopCdnService;
    cdnMarkerService = decision.cdnMarkerService;
    if (!stopCdnService) {
      const preserve = new Set(cdnUnitsToPreserve(cdn.serviceName, cdn));
      exit = exit.filter((u) => !preserve.has(u));
      if (
        cdn.hcDelayEnabled &&
        otherExitPairHasActiveCdn(opts.db, opts.exitProfileId, opts.pairId)
      ) {
        exit = exit.filter((u) => !u.startsWith("cdn-hc-delay"));
      }
    } else if (!cdn.hcDelayEnabled) {
      exit = exit.filter((u) => !u.startsWith("cdn-hc-delay"));
    }
  }

  if (opts.preserveSharedBackbone) {
    const shared = renderCtx ? sharedBackboneUnits(renderCtx) : legacySharedBackboneUnits();
    entry = entry.filter((u) => !shared.has(u));
    exit = exit.filter((u) => !shared.has(u));
    if (renderCtx && isIsolatedRelayPair(config)) {
      /* backbone set already exact */
    }
  }

  return { entry, exit, cdnMarkerService, warnings };
}
