import { apiFetch } from "./client";

export type VpnUserChainSummary = {
  id: number;
  name: string;
  relayPairId: number | null;
  relaySubscriberId: number | null;
  applyStatus: string | null;
  protocols: string[];
};

export type VpnUserStatus = "online" | "active" | "disabled" | "over_limit" | "expired";

export type VpnUser = {
  id: string;
  name: string;
  enabled: boolean;
  status?: VpnUserStatus;
  uploadBytes?: number;
  downloadBytes?: number;
  totalBytes?: number;
  trafficLimitBytes?: number;
  trafficLimitGb?: number;
  expireAt?: number;
  lastSeenAt?: string | null;
  onlineConnections?: number;
  statsUpdatedAt?: string | null;
  subscriptionPath: string;
  subscriptionUrl: string;
  subscriptionBaseConfigured?: boolean;
  chainIds: number[];
  chains: VpnUserChainSummary[];
  createdAt: string;
  updatedAt: string;
};

export type ChainSyncResult = {
  chainId: number;
  chainName: string;
  relayPairId: number | null;
  status: "synced" | "pending_apply" | "needs_sync" | "no_relay" | "error";
  detail?: string;
};

export type VpnUsersListResponse = {
  users: VpnUser[];
};

export type VpnUserMutationResponse = {
  user: VpnUser;
  syncResults: ChainSyncResult[];
};

export type VpnUserStatsSyncResponse = {
  ok: true;
  syncedPairs: number;
  skipped?: boolean;
  reason?: string;
  errors: string[];
  users: VpnUser[];
};

export const vpnUsersQueryKey = ["vpn-users"] as const;

export function fetchVpnUsers() {
  return apiFetch<VpnUsersListResponse>("/api/users");
}

export function createVpnUser(body: {
  name: string;
  chainIds?: number[];
  enabled?: boolean;
  trafficLimitGb?: number;
  expireAt?: number | string | null;
}) {
  return apiFetch<VpnUserMutationResponse>("/api/users", {
    method: "POST",
    body,
  });
}

export function updateVpnUser(
  userId: string,
  body: {
    name?: string;
    enabled?: boolean;
    chainIds?: number[];
    trafficLimitGb?: number | null;
    expireAt?: number | string | null;
  },
) {
  return apiFetch<VpnUserMutationResponse>(`/api/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body,
  });
}

export function resetVpnUserTraffic(userId: string) {
  return apiFetch<{ ok: true; user: VpnUser }>(
    `/api/users/${encodeURIComponent(userId)}/reset-traffic`,
    { method: "POST" },
  );
}

export function syncAllVpnUserStats() {
  return apiFetch<VpnUserStatsSyncResponse>("/api/users/stats/sync", {
    method: "POST",
  });
}

export function rotateVpnUserToken(userId: string) {
  return apiFetch<VpnUserMutationResponse>(
    `/api/users/${encodeURIComponent(userId)}/rotate-token`,
    { method: "POST" },
  );
}

export function syncVpnUser(userId: string) {
  return apiFetch<{ ok: true; user: VpnUser; syncResults: ChainSyncResult[] }>(
    `/api/users/${encodeURIComponent(userId)}/sync`,
    { method: "POST" },
  );
}

export function deleteVpnUser(userId: string) {
  return apiFetch<{ ok: true; syncResults: ChainSyncResult[] }>(
    `/api/users/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export function formatTrafficBytes(bytes: number | undefined | null): string {
  const n = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (n < 1024) return `${Math.floor(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

export function resolvePublicSubscriptionUrl(
  user: Pick<VpnUser, "subscriptionPath" | "subscriptionUrl" | "subscriptionBaseConfigured">,
): string {
  if (user.subscriptionBaseConfigured && user.subscriptionUrl) {
    return user.subscriptionUrl;
  }
  if (typeof window !== "undefined" && window.location?.origin && user.subscriptionPath) {
    return `${window.location.origin}${user.subscriptionPath}`;
  }
  return user.subscriptionUrl;
}

export function summarizeSyncResults(results: ChainSyncResult[]): string | null {
  if (!results || results.length === 0) return null;
  const errors = results.filter((r) => r.status === "error");
  if (errors.length > 0) {
    return `Sync error on ${errors.map((e) => `${e.chainName}: ${e.detail ?? "failed"}`).join("; ")}`;
  }
  const synced = results.filter((r) => r.status === "synced").length;
  const pending = results.filter((r) => r.status === "pending_apply").length;
  const needsSync = results.filter((r) => r.status === "needs_sync").length;
  const parts: string[] = [];
  if (synced > 0) parts.push(`${synced} chain${synced === 1 ? "" : "s"} synced live`);
  if (pending > 0) parts.push(`${pending} pending apply`);
  if (needsSync > 0) parts.push(`${needsSync} waiting for SSH sync`);
  return parts.length > 0 ? parts.join(", ") : null;
}
