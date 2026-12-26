import { apiFetch } from "./client";

export type CdnEndpointDto = {
  id: number;
  label: string;
  provider: "yandex-cdn" | "vk-cdn" | "custom";
  originProfileId: number;
  originLabel: string | null;
  originHost: string | null;
  deliveryDomain: string;
  cdnCnameTarget: string | null;
  xhttpPath: string;
  vlessencEnabled: boolean;
  originLockdown: "prep" | "enforced";
  quotaGuardEnabled: boolean;
  monthlyQuotaGb: number;
  listenPort: number;
  serviceName: string;
  nginxConfName: string;
  roles: string[];
  edgeTokenMasked: string;
  notes: string | null;
  lastTest: {
    ok?: boolean;
    steps?: { id: string; ok: boolean; detail: string }[];
    testedAt?: string;
  } | null;
  attachedChainCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ConfigureOriginResult = {
  ok: boolean;
  steps: { id: string; ok: boolean; detail?: string }[];
  error?: string;
  manualFallbackNginx?: string;
};

export type CdnEndpointTestResult = {
  ok: boolean;
  steps: { id: string; ok: boolean; detail: string }[];
  testedAt: string;
};

export const cdnEndpointsQueryKey = ["cdn-endpoints"] as const;

export function fetchCdnEndpoints() {
  return apiFetch<{ endpoints: CdnEndpointDto[] }>("/api/cdn-endpoints");
}

export function createCdnEndpoint(body: Record<string, unknown>) {
  return apiFetch<{ endpoint: CdnEndpointDto }>("/api/cdn-endpoints", { method: "POST", body });
}

export function patchCdnEndpoint(id: number, body: Record<string, unknown>) {
  return apiFetch<{ endpoint: CdnEndpointDto }>(`/api/cdn-endpoints/${id}`, { method: "PATCH", body });
}

export function deleteCdnEndpoint(id: number, force = false) {
  const q = force ? "?force=true" : "";
  return apiFetch<{ ok: true }>(`/api/cdn-endpoints/${id}${q}`, { method: "DELETE" });
}

export function configureCdnEndpointOrigin(id: number) {
  return apiFetch<ConfigureOriginResult>(`/api/cdn-endpoints/${id}/configure-origin`, { method: "POST" });
}

export function testCdnEndpoint(id: number) {
  return apiFetch<CdnEndpointTestResult>(`/api/cdn-endpoints/${id}/test`, { method: "POST" });
}