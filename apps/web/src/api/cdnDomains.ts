import { apiFetch } from "./client";

export type CdnDomainSuggestionDto = {
  domain: string;
  provider: string;
  providerLabel: string;
  usedPaths: string[];
  suggestedPath: string;
  shareable: boolean;
  reason?: string;
  cdnEndpointId?: number;
};

export type CdnDomainsQueryResponse = {
  exitProfileId: number;
  entryProfileId: number;
  domainsOnExit: CdnDomainSuggestionDto[];
  domainsOnOtherOrigins: Array<{ domain: string; originLabel: string }>;
  existingRelayPairId?: number;
  existingShared?: {
    relayPairId: number;
    chainIds: number[];
    deliveryDomain: string | null;
    provider?: string | null;
    providerLabel: string | null;
    xhttpPath?: string | null;
    cdnEndpointId?: number | null;
  };
};

export function fetchCdnDomains(entryProfileId: number, exitProfileId: number) {
  const params = new URLSearchParams({
    entryProfileId: String(entryProfileId),
    exitProfileId: String(exitProfileId),
  });
  return apiFetch<CdnDomainsQueryResponse>(`/api/cdn-domains?${params.toString()}`);
}