import { apiFetch } from "./client";

export type VpnUserChainSummary = {
  id: number;
  name: string;
  relayPairId: number | null;
  relaySubscriberId: number | null;
  applyStatus: string | null;
  protocols: string[];
};

export type VpnUser = {
  id: string;
  name: string;
  enabled: boolean;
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

export const vpnUsersQueryKey = ["vpn-users"] as const;

export function fetchVpnUsers() {
  return apiFetch<VpnUsersListResponse>("/api/users");
}

export function createVpnUser(body: {
  name: string;
  chainIds?: number[];
  enabled?: boolean;
}) {
  return apiFetch<VpnUserMutationResponse>("/api/users", {
    method: "POST",
    body,
  });
}

export function updateVpnUser(
  userId: string,
  body: { name?: string; enabled?: boolean; chainIds?: number[] },
) {
  return apiFetch<VpnUserMutationResponse>(`/api/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body,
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
