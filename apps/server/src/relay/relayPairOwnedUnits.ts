import type { Database } from "bun:sqlite";
import { effectiveCdnFallback, effectiveCdnSecrets, withEffectiveCdnConfig } from "../cdnEndpoints/effective";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildRelayRenderContext, type RelayRenderContext } from "./relayRenderContext";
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
  exitProfileHasCdnEndpoint,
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
  if (PROTECTED.has(unit)) return true;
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

function stripExitCdnCandidates(exit: string[], cdnServiceName: string | null): string[] {
  return exit.filter((u) => {
    if (u.startsWith("cdn-hc-delay")) return false;
    if (u.includes("cdn-quota-guard")) return false;
    if (cdnServiceName && u === `${cdnServiceName}.service`) return false;
    return true;
  });
}

function appendOwnCdnStopUnits(
  exit: string[],
  db: Database,
  opts: { pairId: number; exitProfileId: number; cdn: CdnFallbackEndpoint },
): string[] {
  const add: string[] = [`${opts.cdn.serviceName}.service`];
  if (opts.cdn.scopedHostFiles === true && opts.cdn.quotaGuardEnabled) {
    const base = cdnQuotaGuardUnitBase(opts.cdn.serviceName, opts.cdn);
    add.push(`${base}.service`, `${base}.timer`);
  }
  const hcDelayOk =
    opts.cdn.hcDelayEnabled &&
    !otherExitPairHasActiveCdn(db, opts.exitProfileId, opts.pairId) &&
    !exitProfileHasCdnEndpoint(db, opts.exitProfileId);
  if (hcDelayOk) {
    add.push("cdn-hc-delay.service", "cdn-hc-delay-xray.service");
  }
  return uniqueSorted([...exit, ...add]);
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
  const unit = `${serviceName}.service`;

  if (PROTECTED.has(unit)) {
    warnings.push(`Protected CDN unit ${unit} was left running.`);
    return { stopCdnService: false, cdnMarkerService: null, warnings };
  }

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
  const cdnServiceName = cdn?.serviceName?.trim() ?? null;
  exit = stripExitCdnCandidates(exit, cdnServiceName);

  let cdnMarkerService: string | null = null;
  if (cdn) {
    const decision = decideCdnStopBehavior(opts.db, {
      relayPairId: opts.pairId,
      exitProfileId: opts.exitProfileId,
      config,
      cdn,
    });
    warnings.push(...decision.warnings);
    cdnMarkerService = decision.cdnMarkerService;
    if (decision.stopCdnService) {
      exit = appendOwnCdnStopUnits(exit, opts.db, {
        pairId: opts.pairId,
        exitProfileId: opts.exitProfileId,
        cdn,
      });
    }
  }

  if (opts.preserveSharedBackbone) {
    const shared = renderCtx ? sharedBackboneUnits(renderCtx) : legacySharedBackboneUnits();
    entry = entry.filter((u) => !shared.has(u));
    exit = exit.filter((u) => !shared.has(u));
  }

  entry = entry.filter((u) => !isNeverStopUnit(u, renderCtx));
  exit = exit.filter((u) => !isNeverStopUnit(u, renderCtx));

  return { entry, exit, cdnMarkerService, warnings };
}
