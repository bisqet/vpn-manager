import type { RelayAdoptionState, RelayPairConfig } from "./types";

/** API-safe adoption summary (no multi-KiB snapshots or rule blobs). */
export type RelayAdoptionPublicSummary = {
  entryNginxSubsConfPath?: string;
  sidecarAdoptions?: RelayAdoptionState["sidecarAdoptions"];
  panelInboundCount?: number;
  panelCatalogCount?: number;
  hasEntryFastSnapshot?: boolean;
  hasRuexitNftSnapshot?: boolean;
  hasSubsUsersSnapshot?: boolean;
  skipGeoRefreshTimers?: boolean;
  skipSidecarInstallScript?: boolean;
  ratholeServiceNames?: string[];
  subsSyncE2eBundleHost?: string;
};

export function adoptionSummaryForApi(adoption?: RelayAdoptionState): RelayAdoptionPublicSummary | undefined {
  if (!adoption) return undefined;
  return {
    entryNginxSubsConfPath: adoption.entryNginxSubsConfPath,
    sidecarAdoptions: adoption.sidecarAdoptions,
    panelInboundCount: adoption.panelInboundAdoptions?.length,
    panelCatalogCount: adoption.panelCatalog?.length,
    hasEntryFastSnapshot: Boolean(
      adoption.entryFastRouteRules?.length && adoption.entryFastDns && adoption.entryFastOutbounds?.length,
    ),
    hasRuexitNftSnapshot: Boolean(adoption.ruexitAwgNftSnapshot?.trim()),
    hasSubsUsersSnapshot: Boolean(adoption.subsUsersJsonSnapshot?.trim()),
    skipGeoRefreshTimers: adoption.skipGeoRefreshTimers,
    skipSidecarInstallScript: adoption.skipSidecarInstallScript,
    ratholeServiceNames: adoption.ratholeServiceNames,
    subsSyncE2eBundleHost: adoption.subsSyncE2eBundleHost,
  };
}

/** Strip credentials and large blobs before API responses. */
export function redactRelayConfigForApi(config: RelayPairConfig): RelayPairConfig {
  if (!config.adoption) return config;
  const summary = adoptionSummaryForApi(config.adoption);
  return {
    ...config,
    adoption: summary as unknown as RelayAdoptionState,
  };
}