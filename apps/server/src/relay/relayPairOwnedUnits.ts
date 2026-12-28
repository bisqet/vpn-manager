import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildRelayRenderContext, type RelayRenderContext } from "./relayRenderContext";
import { activeCdnFallback } from "./cdnFallback/schema";
import { isIsolatedRelayPair } from "./isolatedRelay";
import {
  entryRelayUnitNamesForContext,
  exitRelayUnitNamesForContext,
} from "./relayApplyPaths";
import { PROTECTED_UNITS } from "./relayTeardown";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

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

function isNeverStopUnit(unit: string): boolean {
  if (PROTECTED.has(unit)) return true;
  const lower = unit.toLowerCase();
  if (lower.endsWith("-fw.service")) return true;
  for (const frag of NEVER_STOP_UNIT_SUBSTRINGS) {
    if (lower.includes(frag)) return true;
  }
  return false;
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

function filterBackboneSharedUnits(units: string[], bbNs: string): string[] {
  const needle = bbNs.toLowerCase();
  return units.filter((u) => !u.toLowerCase().includes(needle));
}

export function resolveRelayStopCandidateUnits(input: {
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  preserveSharedBackbone: boolean;
  stopCdnService: boolean;
}): { entry: string[]; exit: string[]; cdnServiceName: string | null } {
  const renderCtx: RelayRenderContext | undefined = input.config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: input.pairId,
        entryProfileId: input.entryProfileId,
        exitProfileId: input.exitProfileId,
        config: input.config,
      })
    : undefined;
  const pairIds = {
    pairId: input.pairId,
    entryProfileId: input.entryProfileId,
    exitProfileId: input.exitProfileId,
  };
  const entryFiles = renderEntryRelayFiles(
    input.config,
    input.secrets,
    undefined,
    undefined,
    renderCtx,
    pairIds,
  ).files;
  const exitFiles = renderExitRelayFiles(
    input.config,
    input.secrets,
    undefined,
    renderCtx,
    pairIds,
  ).files;

  let entry = uniqueSorted([
    ...unitsFromRenderedFiles(entryFiles),
    ...entryRelayUnitNamesForContext(renderCtx),
  ]);
  let exit = uniqueSorted([
    ...unitsFromRenderedFiles(exitFiles),
    ...exitRelayUnitNamesForContext(renderCtx, input.config),
  ]);

  entry = entry.filter((u) => !isNeverStopUnit(u));
  exit = exit.filter((u) => !isNeverStopUnit(u));

  const cdn = activeCdnFallback(input.config);
  const cdnServiceName = cdn?.serviceName?.trim() || null;
  const cdnUnit = cdnServiceName ? `${cdnServiceName}.service` : null;

  if (!input.stopCdnService && cdnUnit) {
    exit = exit.filter((u) => u !== cdnUnit);
  }

  if (input.preserveSharedBackbone && renderCtx && isIsolatedRelayPair(input.config)) {
    entry = filterBackboneSharedUnits(entry, renderCtx.bbNs);
    exit = filterBackboneSharedUnits(exit, renderCtx.bbNs);
  }

  return { entry, exit, cdnServiceName };
}