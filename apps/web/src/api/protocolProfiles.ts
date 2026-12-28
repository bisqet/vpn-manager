import { apiFetch } from "./client";

export type ProtocolProfileCatalogEntry = {
  kind: string;
  key: string;
  label: string;
  transport: string;
  defaultPorts: number[];
  role: string;
  chains: Array<{
    id: number;
    name: string;
    cdnDeliveryDomain?: string | null;
    cdnProviderLabel?: string | null;
  }>;
  health: {
    probeOk24h: number;
    probeFail24h: number;
    availabilityPct24h: number | null;
    lastProbeAt: string | null;
  };
};

export type ProtocolProfilesCatalogResponse = {
  profiles: ProtocolProfileCatalogEntry[];
  collectedAt: string;
};

export const protocolProfilesQueryKey = ["protocol-profiles"] as const;

export function fetchProtocolProfilesCatalog() {
  return apiFetch<ProtocolProfilesCatalogResponse>("/api/protocol-profiles");
}