import { createHash } from "node:crypto";
import { entryHopWantsEarlyTermination, type CompiledChainRouting } from "./chainRoutingCompile";
import { isIsolatedRelayPair } from "./isolatedRelay";
import type { RelayPairConfig, RatholeServiceDef, RelayPairSecrets } from "./types";
import { shouldRenderExitXraySidecar, shouldRenderVisionSidecar } from "./relaySidecarAuth";

/** Client-facing services terminated on the entry in early_terminate mode. */
export const TERMINATED_FORWARD_SERVICE_NAMES = [
  "hy2",
  "hy2b",
  "h3",
  "tuic",
  "xreality",
  "vision",
  "yahoo",
] as const;

/** Always L4-passthrough on the entry (exit decrypts / enforces). */
export const PASSTHROUGH_FORWARD_SERVICE_NAMES = ["awg", "yahoo_slitok", "selfsteal"] as const;

export type EntryTerminationPlan = {
  early: boolean;
  terminatedServices: string[];
  passthroughServices: string[];
};

export function chainGatewayUuidFromSyncKey(syncKey: string): string {
  const raw = createHash("sha256").update(`${syncKey}:chain-gw-v1`).digest().subarray(0, 16);
  raw[6] = (raw[6]! & 0x0f) | 0x40;
  raw[8] = (raw[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(raw).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function serviceRenderedOnEntry(
  name: string,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): boolean {
  if (name === "selfsteal") return false;
  if (name === "h3" || name === "xreality") {
    return shouldRenderExitXraySidecar(config, secrets);
  }
  if (name === "vision" || name === "yahoo") {
    return shouldRenderVisionSidecar(config, secrets);
  }
  if (name === "hy2" || name === "hy2b" || name === "tuic") {
    return true;
  }
  return TERMINATED_FORWARD_SERVICE_NAMES.includes(name as (typeof TERMINATED_FORWARD_SERVICE_NAMES)[number]);
}

export function planEntryTermination(
  compiled: CompiledChainRouting,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): EntryTerminationPlan {
  const early =
    entryHopWantsEarlyTermination(compiled) &&
    isIsolatedRelayPair(config) &&
    config.adoption == null;

  if (!early) {
    const all = (config.ratholeServices ?? []).map((s) => s.name);
    return { early: false, terminatedServices: [], passthroughServices: all };
  }

  const terminatedServices = TERMINATED_FORWARD_SERVICE_NAMES.filter((name) =>
    serviceRenderedOnEntry(name, config, secrets),
  );
  const passthroughServices = [
    ...PASSTHROUGH_FORWARD_SERVICE_NAMES,
    ...TERMINATED_FORWARD_SERVICE_NAMES.filter((name) => !terminatedServices.includes(name)),
  ];
  return { early: true, terminatedServices, passthroughServices };
}

export function ratholeServicesForEntryForwards(
  services: RatholeServiceDef[],
  plan: EntryTerminationPlan,
): RatholeServiceDef[] {
  if (!plan.early) return services;
  const passthrough = new Set(plan.passthroughServices);
  return services.filter((s) => passthrough.has(s.name));
}

export function entryForwardInboundTagsForPlan(
  services: RatholeServiceDef[],
  plan: EntryTerminationPlan,
): string[] {
  const tags = entryForwardInboundTagsFromServices(ratholeServicesForEntryForwards(services, plan));
  if (plan.early) {
    tags.push("chain-dial-in");
  }
  return tags;
}

function entryForwardInboundTagsFromServices(services: RatholeServiceDef[]): string[] {
  return services.map((s) => `fwd-${s.name}`);
}