import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { Link, useBeforeUnload, useBlocker } from "react-router-dom";
import { UnsavedChangesDialog } from "../components/UnsavedChangesDialog";
import { ApiError } from "../api/client";
import {
  createVpnUser,
  deleteVpnUser,
  fetchVpnUsers,
  formatTrafficBytes,
  resetVpnUserTraffic,
  resolvePublicSubscriptionUrl,
  rotateVpnUserToken,
  summarizeSyncResults,
  syncAllVpnUserStats,
  syncVpnUser,
  updateVpnUser,
  vpnUsersQueryKey,
  type VpnUser,
  type VpnUserStatus,
} from "../api/users";
import {
  chainRouteLabel,
  chainsQueryKey,
  fetchChains,
  type Chain,
} from "../api/chains";
import {
  buildChainAccessPatchBody,
  chainIdsEqual,
  hasChainIdDiff,
} from "./userChainAccess";

type EditDraft = {
  name: string;
  trafficLimitGb: string;
  expireDate: string;
};

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Request failed";
}

function chainStatusBadge(chain: Chain): { label: string; bg: string; fg: string; border: string } {
  const status = chain.relay?.applyStatus;
  if (status === "applied") {
    return { label: "Ready", bg: "#dcfce7", fg: "#166534", border: "#86efac" };
  }
  if (status === "degraded" || status === "error") {
    return { label: status === "degraded" ? "Degraded" : "Error", bg: "#fee2e2", fg: "#991b1b", border: "#fca5a5" };
  }
  if (status === "applying") {
    return { label: "Applying", bg: "#dbeafe", fg: "#1e40af", border: "#93c5fd" };
  }
  return { label: "Not applied", bg: "#f3f4f6", fg: "#374151", border: "#d1d5db" };
}

function resolveUserStatus(user: VpnUser): VpnUserStatus {
  if (user.status) return user.status;
  if (!user.enabled) return "disabled";
  const nowSec = Math.floor(Date.now() / 1000);
  if ((user.expireAt ?? 0) > 0 && (user.expireAt ?? 0) <= nowSec) return "expired";
  const used = (user.uploadBytes ?? 0) + (user.downloadBytes ?? 0);
  if ((user.trafficLimitBytes ?? 0) > 0 && used >= (user.trafficLimitBytes ?? 0)) return "over_limit";
  if ((user.onlineConnections ?? 0) > 0) return "online";
  return "active";
}

function userStatusBadge(user: VpnUser): { label: string; bg: string; fg: string; border: string; dot?: string } {
  const status = resolveUserStatus(user);
  if (status === "online") {
    const conns = user.onlineConnections ?? 1;
    return {
      label: conns > 1 ? `Online (${conns})` : "Online",
      bg: "#dcfce7",
      fg: "#166534",
      border: "#86efac",
      dot: "#16a34a",
    };
  }
  if (status === "over_limit") {
    return { label: "Over limit", bg: "#fee2e2", fg: "#991b1b", border: "#fca5a5" };
  }
  if (status === "expired") {
    return { label: "Expired", bg: "#fef3c7", fg: "#92400e", border: "#fcd34d" };
  }
  if (status === "disabled") {
    return { label: "Disabled", bg: "#f3f4f6", fg: "#6b7280", border: "#d1d5db" };
  }
  return { label: "Active", bg: "#ecfdf5", fg: "#065f46", border: "#a7f3d0" };
}

function formatUnixDate(unixSec: number | undefined): string {
  if (!unixSec || unixSec <= 0) return "Never";
  try {
    return new Date(unixSec * 1000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "Never";
  }
}

function unixSecToDateInput(unixSec: number | undefined): string {
  if (!unixSec || unixSec <= 0) return "";
  try {
    return new Date(unixSec * 1000).toISOString().slice(0, 10);
  } catch {
    return "";
  }
}

function dateInputToUnixSec(dateStr: string): number {
  const trimmed = dateStr.trim();
  if (!trimmed) return 0;
  const ms = Date.parse(`${trimmed}T23:59:59Z`);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.floor(ms / 1000);
}

function formatLastSeen(isoOrSql: string | null | undefined): string {
  if (!isoOrSql) return "Never";
  const normalized = isoOrSql.includes("T") ? isoOrSql : `${isoOrSql.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return isoOrSql;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export default function UsersPage() {
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const [newLimitGb, setNewLimitGb] = useState("");
  const [newExpireDate, setNewExpireDate] = useState("");
  const [selectedCreateChainIds, setSelectedCreateChainIds] = useState<number[]>([]);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [expandedUrlUserId, setExpandedUrlUserId] = useState<string | null>(null);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft>({ name: "", trafficLimitGb: "", expireDate: "" });
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [chainAccessDrafts, setChainAccessDrafts] = useState<Record<string, number[]>>({});
  const [chainAccessErrors, setChainAccessErrors] = useState<Record<string, string>>({});
  const [unsavedPrompt, setUnsavedPrompt] = useState<{
    message: string;
    pendingAction: () => void;
    resetBlocker?: () => void;
  } | null>(null);
  const [unsavedDialogSaving, setUnsavedDialogSaving] = useState(false);
  const [unsavedDialogError, setUnsavedDialogError] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: vpnUsersQueryKey,
    queryFn: fetchVpnUsers,
  });

  const chainsQuery = useQuery({
    queryKey: chainsQueryKey,
    queryFn: fetchChains,
  });

  const chains = chainsQuery.data ?? [];
  const users = usersQuery.data?.users ?? [];

  function getEffectiveChainIds(user: VpnUser): number[] {
    return chainAccessDrafts[user.id] ?? user.chainIds;
  }

  function isUserChainAccessDirty(user: VpnUser): boolean {
    const draft = chainAccessDrafts[user.id];
    return draft !== undefined && hasChainIdDiff(user.chainIds, draft);
  }

  const dirtyChainUsers = users.filter(isUserChainAccessDirty);
  const anyChainAccessDirty = dirtyChainUsers.length > 0;

  const navigationBlocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      anyChainAccessDirty && currentLocation.pathname !== nextLocation.pathname,
  );

  useBeforeUnload(
    useCallback(
      (event) => {
        if (anyChainAccessDirty) {
          event.preventDefault();
        }
      },
      [anyChainAccessDirty],
    ),
  );

  useEffect(() => {
    if (navigationBlocker.state !== "blocked" || unsavedPrompt !== null) return;
    setUnsavedDialogError(null);
    setUnsavedPrompt({
      message:
        "You have unsaved chain access changes. Save or discard them before leaving the Users page.",
      pendingAction: () => navigationBlocker.proceed?.(),
      resetBlocker: () => navigationBlocker.reset?.(),
    });
  }, [navigationBlocker, unsavedPrompt, anyChainAccessDirty]);

  const totalOnlineUsers = users.filter((u) => resolveUserStatus(u) === "online").length;
  const totalUploadAll = users.reduce((acc, u) => acc + (u.uploadBytes ?? 0), 0);
  const totalDownloadAll = users.reduce((acc, u) => acc + (u.downloadBytes ?? 0), 0);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey }),
      queryClient.invalidateQueries({ queryKey: chainsQueryKey }),
    ]);
  }

  const refreshStatsMutation = useMutation({
    mutationFn: () => syncAllVpnUserStats(),
    onSuccess: async (res) => {
      setBannerError(null);
      if (res.skipped) {
        setBannerMessage(`Stats sync skipped: ${res.reason ?? "SSH disabled"}.`);
      } else if (res.errors.length > 0) {
        setBannerError(`Stats synced on ${res.syncedPairs} pair(s) with errors: ${res.errors.join("; ")}`);
      } else {
        setBannerMessage(`Traffic stats refreshed from ${res.syncedPairs} relay pair(s).`);
      }
      queryClient.setQueryData(vpnUsersQueryKey, { users: res.users });
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const limitVal = newLimitGb.trim() ? Number(newLimitGb.trim()) : 0;
      const expireVal = dateInputToUnixSec(newExpireDate);
      return createVpnUser({
        name: newName.trim(),
        chainIds: selectedCreateChainIds,
        trafficLimitGb: Number.isFinite(limitVal) && limitVal > 0 ? limitVal : 0,
        expireAt: expireVal,
      });
    },
    onSuccess: async (res) => {
      setNewName("");
      setNewLimitGb("");
      setNewExpireDate("");
      setSelectedCreateChainIds([]);
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(
        syncNote
          ? `User "${res.user.name}" created (${syncNote}).`
          : `User "${res.user.name}" created.`,
      );
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      userId,
      body,
    }: {
      userId: string;
      body: {
        name?: string;
        enabled?: boolean;
        chainIds?: number[];
        trafficLimitGb?: number | null;
        expireAt?: number | string | null;
      };
    }) => {
      setBusyUserId(userId);
      return updateVpnUser(userId, body);
    },
    onSuccess: async (res) => {
      setEditingUserId(null);
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(
        syncNote
          ? `Updated "${res.user.name}" (${syncNote}).`
          : `Updated "${res.user.name}".`,
      );
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
    onSettled: () => setBusyUserId(null),
  });

  const resetTrafficMutation = useMutation({
    mutationFn: (userId: string) => {
      setBusyUserId(userId);
      return resetVpnUserTraffic(userId);
    },
    onSuccess: async (res) => {
      setBannerError(null);
      setBannerMessage(`Reset traffic counters for "${res.user.name}".`);
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
    onSettled: () => setBusyUserId(null),
  });

  const rotateMutation = useMutation({
    mutationFn: (userId: string) => {
      setBusyUserId(userId);
      return rotateVpnUserToken(userId);
    },
    onSuccess: async (res) => {
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(
        syncNote
          ? `Rotated subscription link for "${res.user.name}" (${syncNote}).`
          : `Rotated subscription link for "${res.user.name}".`,
      );
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
    onSettled: () => setBusyUserId(null),
  });

  const syncMutation = useMutation({
    mutationFn: (userId: string) => {
      setBusyUserId(userId);
      return syncVpnUser(userId);
    },
    onSuccess: async (res) => {
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(
        syncNote
          ? `Synced "${res.user.name}": ${syncNote}.`
          : `Synced "${res.user.name}".`,
      );
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
    onSettled: () => setBusyUserId(null),
  });

  const deleteMutation = useMutation({
    mutationFn: (userId: string) => {
      setBusyUserId(userId);
      return deleteVpnUser(userId);
    },
    onSuccess: async (res) => {
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(syncNote ? `User deleted (${syncNote}).` : "User deleted.");
      await refreshAll();
    },
    onError: (err) => {
      setBannerMessage(null);
      setBannerError(getErrorMessage(err));
    },
    onSettled: () => setBusyUserId(null),
  });

  const saveChainAccessMutation = useMutation({
    mutationFn: async ({
      userId,
      baseline,
      draft,
    }: {
      userId: string;
      baseline: number[];
      draft: number[];
    }) => {
      const body = buildChainAccessPatchBody(baseline, draft);
      if (!body) return null;
      setBusyUserId(userId);
      return updateVpnUser(userId, body);
    },
    onSuccess: async (res, variables) => {
      if (!res) return;
      setChainAccessDrafts((prev) => {
        const { [variables.userId]: _removed, ...rest } = prev;
        return rest;
      });
      setChainAccessErrors((prev) => {
        const { [variables.userId]: _removed, ...rest } = prev;
        return rest;
      });
      setBannerError(null);
      const syncNote = summarizeSyncResults(res.syncResults);
      setBannerMessage(
        syncNote
          ? `Saved chain access for "${res.user.name}" (${syncNote}).`
          : `Saved chain access for "${res.user.name}".`,
      );
      await refreshAll();
    },
    onError: (err, variables) => {
      const message = getErrorMessage(err);
      setChainAccessErrors((prev) => ({ ...prev, [variables.userId]: message }));
    },
    onSettled: () => setBusyUserId(null),
  });

  async function saveAllDirtyChainAccess(): Promise<{ ok: true } | { ok: false; error: string }> {
    const toSave = users.filter((u) => {
      const draft = chainAccessDrafts[u.id];
      return draft !== undefined && hasChainIdDiff(u.chainIds, draft);
    });
    for (const user of toSave) {
      const draft = chainAccessDrafts[user.id];
      if (draft === undefined) continue;
      try {
        const res = await saveChainAccessMutation.mutateAsync({
          userId: user.id,
          baseline: user.chainIds,
          draft,
        });
        if (res === null && hasChainIdDiff(user.chainIds, draft)) {
          return { ok: false, error: "No changes to save." };
        }
      } catch (err) {
        return { ok: false, error: getErrorMessage(err) };
      }
    }
    return { ok: true };
  }

  function discardAllChainAccessDrafts() {
    setChainAccessDrafts({});
    setChainAccessErrors({});
  }

  function discardChainAccessDraft(userId: string) {
    setChainAccessDrafts((prev) => {
      const { [userId]: _removed, ...rest } = prev;
      return rest;
    });
    setChainAccessErrors((prev) => {
      const { [userId]: _removed, ...rest } = prev;
      return rest;
    });
  }

  function closeUnsavedPrompt() {
    unsavedPrompt?.resetBlocker?.();
    setUnsavedPrompt(null);
    setUnsavedDialogError(null);
    setUnsavedDialogSaving(false);
  }

  function requestWithUnsavedChainGuard(message: string, pendingAction: () => void) {
    if (!anyChainAccessDirty) {
      pendingAction();
      return;
    }
    setUnsavedDialogError(null);
    setUnsavedPrompt({ message, pendingAction });
  }

  async function handleUnsavedDialogSave() {
    setUnsavedDialogSaving(true);
    setUnsavedDialogError(null);
    const result = await saveAllDirtyChainAccess();
    setUnsavedDialogSaving(false);
    if (!result.ok) {
      setUnsavedDialogError(result.error);
      return;
    }
    const action = unsavedPrompt?.pendingAction;
    const resetBlocker = unsavedPrompt?.resetBlocker;
    setUnsavedPrompt(null);
    setUnsavedDialogError(null);
    resetBlocker?.();
    action?.();
  }

  function handleUnsavedDialogDiscard() {
    const action = unsavedPrompt?.pendingAction;
    discardAllChainAccessDrafts();
    const resetBlocker = unsavedPrompt?.resetBlocker;
    setUnsavedPrompt(null);
    setUnsavedDialogError(null);
    resetBlocker?.();
    action?.();
  }

  function toggleCreateChain(chainId: number) {
    setSelectedCreateChainIds((prev) =>
      prev.includes(chainId) ? prev.filter((id) => id !== chainId) : [...prev, chainId],
    );
  }

  function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    if (!newName.trim() || createMutation.isPending) return;
    createMutation.mutate();
  }

  function toggleUserChainDraft(user: VpnUser, chainId: number) {
    setChainAccessDrafts((prev) => {
      const current = prev[user.id] ?? [...user.chainIds];
      const hasAccess = current.includes(chainId);
      const next = hasAccess ? current.filter((id) => id !== chainId) : [...current, chainId];
      if (chainIdsEqual(next, user.chainIds)) {
        const { [user.id]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [user.id]: next };
    });
    setChainAccessErrors((prev) => {
      const { [user.id]: _removed, ...rest } = prev;
      return rest;
    });
  }

  function saveUserChainAccess(user: VpnUser) {
    const draft = chainAccessDrafts[user.id];
    if (draft === undefined) return;
    saveChainAccessMutation.mutate({
      userId: user.id,
      baseline: user.chainIds,
      draft,
    });
  }

  function applyOpenEditUser(user: VpnUser) {
    if (editingUserId === user.id) {
      setEditingUserId(null);
      return;
    }
    setEditingUserId(user.id);
    setEditDraft({
      name: user.name,
      trafficLimitGb: (user.trafficLimitGb ?? 0) > 0 ? String(user.trafficLimitGb) : "",
      expireDate: unixSecToDateInput(user.expireAt),
    });
  }

  function openEditUser(user: VpnUser) {
    const actionLabel = editingUserId === user.id ? "close user settings" : "edit another user";
    requestWithUnsavedChainGuard(
      `You have unsaved chain access changes. Save or discard them before you ${actionLabel}.`,
      () => applyOpenEditUser(user),
    );
  }

  function handleEditSubmit(e: FormEvent, userId: string) {
    e.preventDefault();
    const trimmedName = editDraft.name.trim();
    if (!trimmedName) return;
    const rawLimit = editDraft.trafficLimitGb.trim();
    const limitNum = rawLimit === "" ? 0 : Number(rawLimit);
    if (!Number.isFinite(limitNum) || limitNum < 0) {
      setBannerError("Quota (GB) must be a non-negative number.");
      return;
    }
    updateMutation.mutate({
      userId,
      body: {
        name: trimmedName,
        trafficLimitGb: limitNum,
        expireAt: dateInputToUnixSec(editDraft.expireDate),
      },
    });
  }

  async function handleCopySubscriptionUrl(user: VpnUser) {
    const url = resolvePublicSubscriptionUrl(user);
    setExpandedUrlUserId(user.id);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      }
      setCopiedUserId(user.id);
      setTimeout(() => {
        setCopiedUserId((cur) => (cur === user.id ? null : cur));
      }, 2000);
    } catch {
      setBannerMessage("Subscription URL shown below — copy it manually.");
    }
  }

  return (
    <div style={pageStyle}>
      <UnsavedChangesDialog
        open={unsavedPrompt !== null}
        title="Unsaved chain access"
        message={unsavedPrompt?.message ?? ""}
        saving={unsavedDialogSaving || saveChainAccessMutation.isPending}
        saveError={unsavedDialogError}
        onSave={() => void handleUnsavedDialogSave()}
        onDiscard={handleUnsavedDialogDiscard}
        onCancel={closeUnsavedPrompt}
      />

      <header style={headerStyle}>
        <div>
          <div style={eyebrowStyle}>Subscriptions &amp; traffic</div>
          <h1 style={pageTitleStyle}>Users</h1>
          <p style={subtitleStyle}>
            Each user gets one permanent subscription URL with real-time per-user traffic accounting,
            quotas, and expiry across Xray, Hysteria2, and sing-box.
          </p>
        </div>
        <button
          type="button"
          className="vm-full-width-mobile"
          disabled={refreshStatsMutation.isPending}
          onClick={() => refreshStatsMutation.mutate()}
          style={secondaryButtonStyle}
        >
          {refreshStatsMutation.isPending ? "Refreshing stats..." : "Refresh stats"}
        </button>
      </header>

      {users.length > 0 ? (
        <section style={summaryGridStyle}>
          <div style={summaryCardStyle}>
            <div style={summaryLabelStyle}>Users</div>
            <div style={summaryValueStyle}>{users.length}</div>
          </div>
          <div style={summaryCardStyle}>
            <div style={summaryLabelStyle}>Online now</div>
            <div style={{ ...summaryValueStyle, color: totalOnlineUsers > 0 ? "#166534" : "#111827" }}>
              {totalOnlineUsers}
            </div>
          </div>
          <div style={summaryCardStyle}>
            <div style={summaryLabelStyle}>Total upload</div>
            <div style={summaryValueStyle}>↑ {formatTrafficBytes(totalUploadAll)}</div>
          </div>
          <div style={summaryCardStyle}>
            <div style={summaryLabelStyle}>Total download</div>
            <div style={summaryValueStyle}>↓ {formatTrafficBytes(totalDownloadAll)}</div>
          </div>
        </section>
      ) : null}

      {bannerError ? <div style={errorBoxStyle}>{bannerError}</div> : null}
      {bannerMessage ? <div style={successBoxStyle}>{bannerMessage}</div> : null}

      <section className="vm-card" style={cardStyle}>
        <h2 style={sectionTitleStyle}>Add user</h2>
        <form onSubmit={handleCreateSubmit} style={{ display: "grid", gap: "14px", marginTop: "12px" }}>
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            <input
              type="text"
              name="userName"
              placeholder="User name (e.g. Alice, Phone, Laptop)"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              style={inputStyle}
            />
            <input
              type="number"
              name="trafficLimitGb"
              min="0"
              step="0.5"
              placeholder="Quota GB (0 = unlimited)"
              value={newLimitGb}
              onChange={(e) => setNewLimitGb(e.target.value)}
              style={compactInputStyle}
            />
            <input
              type="date"
              name="expireDate"
              aria-label="Expiry date"
              title="Optional expiry date"
              value={newExpireDate}
              onChange={(e) => setNewExpireDate(e.target.value)}
              style={compactInputStyle}
            />
            <button
              type="submit"
              className="vm-full-width-mobile"
              disabled={createMutation.isPending || !newName.trim()}
              style={primaryButtonStyle}
            >
              {createMutation.isPending ? "Creating..." : "Create user"}
            </button>
          </div>

          <div>
            <div style={fieldLabelStyle}>Chain access</div>
            {chains.length === 0 ? (
              <p style={helperTextStyle}>
                No chains yet. <Link to="/chains">Create a chain</Link> first, or create the user now
                and assign chains later.
              </p>
            ) : (
              <div className="vm-chain-grid" style={chainCheckboxGridStyle}>
                {chains.map((chain) => {
                  const checked = selectedCreateChainIds.includes(chain.id);
                  const badge = chainStatusBadge(chain);
                  return (
                    <label
                      key={chain.id}
                      style={{
                        ...chainChoiceStyle,
                        borderColor: checked ? "#111827" : "#d1d5db",
                        background: checked ? "#f3f4f6" : "#ffffff",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCreateChain(chain.id)}
                      />
                      <div style={{ display: "grid", gap: "4px", flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 600, color: "#111827" }}>{chain.name}</span>
                          <span
                            style={{
                              ...pillStyle,
                              background: badge.bg,
                              color: badge.fg,
                              borderColor: badge.border,
                            }}
                          >
                            {badge.label}
                          </span>
                        </div>
                        <div style={metaTextStyle}>{chainRouteLabel(chain)}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </form>
      </section>

      <section style={{ display: "grid", gap: "14px" }}>
        {usersQuery.isPending ? (
          <div className="vm-card" style={cardStyle}>Loading users...</div>
        ) : usersQuery.isError ? (
          <div style={errorBoxStyle}>Failed to load users: {getErrorMessage(usersQuery.error)}</div>
        ) : users.length === 0 ? (
          <div className="vm-card" style={cardStyle}>
            <div style={{ fontWeight: 600, color: "#111827" }}>No users yet</div>
            <p style={helperTextStyle}>
              Create your first user above to get a unified subscription link.
            </p>
          </div>
        ) : (
          users.map((user) => {
            const isBusy = busyUserId === user.id;
            const subUrl = resolvePublicSubscriptionUrl(user);
            const showUrl = expandedUrlUserId === user.id;
            const isEditing = editingUserId === user.id;
            const statusBadge = userStatusBadge(user);
            const up = user.uploadBytes ?? 0;
            const down = user.downloadBytes ?? 0;
            const totalUsed = user.totalBytes ?? up + down;
            const limitBytes = user.trafficLimitBytes ?? 0;
            const pct = limitBytes > 0 ? Math.min(100, Math.round((totalUsed / limitBytes) * 100)) : 0;
            const barColor = pct >= 95 ? "#dc2626" : pct >= 75 ? "#d97706" : "#16a34a";

            return (
              <article key={user.id} className="vm-card" style={cardStyle}>
                <div style={userHeaderStyle}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <h2 style={userNameStyle}>{user.name}</h2>
                    <span
                      style={{
                        ...pillStyle,
                        background: statusBadge.bg,
                        color: statusBadge.fg,
                        borderColor: statusBadge.border,
                        gap: "5px",
                      }}
                    >
                      {statusBadge.dot ? (
                        <span
                          style={{
                            width: "7px",
                            height: "7px",
                            borderRadius: "999px",
                            background: statusBadge.dot,
                            display: "inline-block",
                          }}
                        />
                      ) : null}
                      {statusBadge.label}
                    </span>
                    <span style={countPillStyle}>
                      {getEffectiveChainIds(user).length}{" "}
                      {getEffectiveChainIds(user).length === 1 ? "chain" : "chains"}
                    </span>
                  </div>

                  <div className="vm-user-actions" style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="vm-user-actions-primary"
                      onClick={() => void handleCopySubscriptionUrl(user)}
                      style={primarySmallButtonStyle}
                    >
                      {copiedUserId === user.id ? "Copied!" : "Copy subscription URL"}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => openEditUser(user)}
                      style={secondarySmallButtonStyle}
                    >
                      {isEditing ? "Close edit" : "Edit"}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (window.confirm(`Reset traffic counters for "${user.name}" to 0?`)) {
                          resetTrafficMutation.mutate(user.id);
                        }
                      }}
                      style={secondarySmallButtonStyle}
                    >
                      Reset traffic
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        updateMutation.mutate({
                          userId: user.id,
                          body: { enabled: !user.enabled },
                        })
                      }
                      style={secondarySmallButtonStyle}
                    >
                      {user.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => syncMutation.mutate(user.id)}
                      style={secondarySmallButtonStyle}
                    >
                      Sync
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Rotate subscription link for "${user.name}"? Their previous link will stop working.`,
                          )
                        ) {
                          rotateMutation.mutate(user.id);
                        }
                      }}
                      style={secondarySmallButtonStyle}
                    >
                      Rotate link
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Delete user "${user.name}" and revoke their access to all chains?`,
                          )
                        ) {
                          deleteMutation.mutate(user.id);
                        }
                      }}
                      style={dangerSmallButtonStyle}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {/* Per-user traffic stats & quota strip */}
                <div style={statsPanelStyle}>
                  <div style={statsGridStyle}>
                    <div>
                      <div style={statLabelStyle}>Upload</div>
                      <div style={statValueStyle}>↑ {formatTrafficBytes(up)}</div>
                    </div>
                    <div>
                      <div style={statLabelStyle}>Download</div>
                      <div style={statValueStyle}>↓ {formatTrafficBytes(down)}</div>
                    </div>
                    <div>
                      <div style={statLabelStyle}>Total / Quota</div>
                      <div style={statValueStyle}>
                        {formatTrafficBytes(totalUsed)}{" "}
                        <span style={{ color: "#6b7280", fontWeight: 400 }}>
                          / {limitBytes > 0 ? formatTrafficBytes(limitBytes) : "Unlimited"}
                        </span>
                      </div>
                    </div>
                    <div>
                      <div style={statLabelStyle}>Expires</div>
                      <div style={statValueStyle}>{formatUnixDate(user.expireAt)}</div>
                    </div>
                    <div>
                      <div style={statLabelStyle}>Last seen</div>
                      <div style={statValueStyle}>{formatLastSeen(user.lastSeenAt)}</div>
                    </div>
                  </div>
                  {limitBytes > 0 ? (
                    <div style={{ marginTop: "10px" }}>
                      <div style={progressTrackStyle}>
                        <div
                          style={{
                            ...progressFillStyle,
                            width: `${pct}%`,
                            background: barColor,
                          }}
                        />
                      </div>
                      <div style={{ ...metaTextStyle, marginTop: "4px", textAlign: "right" }}>
                        {pct}% of {formatTrafficBytes(limitBytes)} used
                      </div>
                    </div>
                  ) : null}
                </div>

                {isEditing ? (
                  <form
                    onSubmit={(e) => handleEditSubmit(e, user.id)}
                    style={editBoxStyle}
                  >
                    <div style={fieldLabelStyle}>Edit user settings</div>
                    <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "flex-end" }}>
                      <label style={editFieldWrapStyle}>
                        <span style={metaTextStyle}>Name</span>
                        <input
                          type="text"
                          value={editDraft.name}
                          onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                          style={inputStyle}
                        />
                      </label>
                      <label style={editFieldWrapStyle}>
                        <span style={metaTextStyle}>Quota GB (0 = unlimited)</span>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          placeholder="0"
                          value={editDraft.trafficLimitGb}
                          onChange={(e) =>
                            setEditDraft((d) => ({ ...d, trafficLimitGb: e.target.value }))
                          }
                          style={compactInputStyle}
                        />
                      </label>
                      <label style={editFieldWrapStyle}>
                        <span style={metaTextStyle}>Expiry date</span>
                        <div style={{ display: "flex", gap: "6px" }}>
                          <input
                            type="date"
                            value={editDraft.expireDate}
                            onChange={(e) =>
                              setEditDraft((d) => ({ ...d, expireDate: e.target.value }))
                            }
                            style={compactInputStyle}
                          />
                          {editDraft.expireDate ? (
                            <button
                              type="button"
                              onClick={() => setEditDraft((d) => ({ ...d, expireDate: "" }))}
                              style={secondarySmallButtonStyle}
                            >
                              Clear
                            </button>
                          ) : null}
                        </div>
                      </label>
                      <div style={{ display: "flex", gap: "8px" }}>
                        <button
                          type="submit"
                          disabled={isBusy || !editDraft.name.trim()}
                          style={primarySmallButtonStyle}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            requestWithUnsavedChainGuard(
                              "You have unsaved chain access changes. Save or discard them before you close user settings.",
                              () => setEditingUserId(null),
                            )
                          }
                          style={secondarySmallButtonStyle}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  </form>
                ) : null}

                {showUrl ? (
                  <div style={urlBoxStyle}>
                    <code style={{ wordBreak: "break-all", fontSize: "12px", color: "#111827" }}>
                      {subUrl}
                    </code>
                  </div>
                ) : null}

                <div style={dividerStyle} />

                <div
                  style={
                    isUserChainAccessDirty(user)
                      ? {
                          marginTop: "4px",
                          padding: "12px",
                          borderRadius: "10px",
                          border: "1px solid #fcd34d",
                          background: "#fffbeb",
                        }
                      : undefined
                  }
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <div style={fieldLabelStyle}>Chain access</div>
                    {isUserChainAccessDirty(user) ? (
                      <span style={unsavedBadgeStyle}>Unsaved changes</span>
                    ) : null}
                  </div>
                  {chains.length === 0 ? (
                    <p style={helperTextStyle}>No chains available.</p>
                  ) : (
                    <div className="vm-chain-grid" style={chainCheckboxGridStyle}>
                      {chains.map((chain) => {
                        const effectiveIds = getEffectiveChainIds(user);
                        const checked = effectiveIds.includes(chain.id);
                        const badge = chainStatusBadge(chain);
                        const protocols = chain.relay?.protocols ?? ["Hysteria2", "TUIC", "VLESS Vision"];
                        const assignedSummary = user.chains.find((item) => item.id === chain.id);
                        const missingRelaySubscriber =
                          checked && assignedSummary != null && assignedSummary.relaySubscriberId == null;
                        const chainHasRelay = chain.relay?.relayPairId != null;
                        const chainBusy =
                          isBusy ||
                          (saveChainAccessMutation.isPending && busyUserId === user.id);
                        return (
                          <label
                            key={chain.id}
                            style={{
                              ...chainChoiceStyle,
                              borderColor: checked ? "#111827" : "#e5e7eb",
                              background: checked ? "#f9fafb" : "#ffffff",
                              opacity: chainBusy ? 0.65 : 1,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={chainBusy}
                              onChange={() => toggleUserChainDraft(user, chain.id)}
                            />
                            <div style={{ display: "grid", gap: "4px", flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span style={{ fontWeight: 600, color: "#111827" }}>{chain.name}</span>
                                <span
                                  style={{
                                    ...pillStyle,
                                    background: badge.bg,
                                    color: badge.fg,
                                    borderColor: badge.border,
                                  }}
                                >
                                  {badge.label}
                                </span>
                              </div>
                              <div style={metaTextStyle}>{chainRouteLabel(chain)}</div>
                              {chain.hops.length === 2 ? (
                                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {protocols.map((proto) => (
                                    <span key={proto} style={protocolChipStyle}>
                                      {proto}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                              {missingRelaySubscriber ? (
                                <div style={{ ...metaTextStyle, color: "#92400e", marginTop: "2px" }}>
                                  {chainHasRelay
                                    ? "This user's access isn't provisioned yet. Re-sync the user to add subscription profiles for this chain."
                                    : "This chain adds no profiles to the subscription because it has no relay."}
                                </div>
                              ) : null}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  {chainAccessErrors[user.id] ? (
                    <div style={{ ...errorBoxStyle, marginTop: "10px" }}>
                      {chainAccessErrors[user.id]}
                    </div>
                  ) : null}
                  <div style={chainAccessActionsStyle}>
                    <button
                      type="button"
                      disabled={
                        !isUserChainAccessDirty(user) ||
                        saveChainAccessMutation.isPending ||
                        isBusy
                      }
                      onClick={() => saveUserChainAccess(user)}
                      style={primarySmallButtonStyle}
                    >
                      {saveChainAccessMutation.isPending && busyUserId === user.id
                        ? "Saving chain access…"
                        : "Save chain access"}
                    </button>
                    <button
                      type="button"
                      disabled={
                        !isUserChainAccessDirty(user) ||
                        saveChainAccessMutation.isPending ||
                        isBusy
                      }
                      onClick={() => discardChainAccessDraft(user.id)}
                      style={secondarySmallButtonStyle}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}

const pageStyle: CSSProperties = {
  display: "grid",
  gap: "20px",
  maxWidth: "1020px",
};

const headerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
  flexWrap: "wrap",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 600,
  letterSpacing: "0.08em",
  textTransform: "uppercase",
  color: "#6b7280",
};

const pageTitleStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "26px",
  color: "#111827",
};

const subtitleStyle: CSSProperties = {
  margin: "6px 0 0",
  fontSize: "14px",
  color: "#4b5563",
  maxWidth: "740px",
};

const summaryGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: "12px",
};

const summaryCardStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: "10px",
  padding: "12px 14px",
};

const summaryLabelStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  color: "#6b7280",
};

const summaryValueStyle: CSSProperties = {
  marginTop: "4px",
  fontSize: "18px",
  fontWeight: 700,
  color: "#111827",
};

const cardStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #d1d5db",
  borderRadius: "12px",
  padding: "20px",
};

const sectionTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: "16px",
  color: "#111827",
};

const userHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: "12px",
  flexWrap: "wrap",
};

const userNameStyle: CSSProperties = {
  margin: 0,
  fontSize: "18px",
  color: "#111827",
};

const statsPanelStyle: CSSProperties = {
  marginTop: "14px",
  padding: "12px 14px",
  borderRadius: "10px",
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
};

const statsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
  gap: "10px 14px",
};

const statLabelStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  color: "#6b7280",
};

const statValueStyle: CSSProperties = {
  marginTop: "2px",
  fontSize: "14px",
  fontWeight: 600,
  color: "#111827",
};

const progressTrackStyle: CSSProperties = {
  height: "7px",
  borderRadius: "999px",
  background: "#e5e7eb",
  overflow: "hidden",
};

const progressFillStyle: CSSProperties = {
  height: "100%",
  borderRadius: "999px",
  transition: "width 0.25s ease",
};

const editBoxStyle: CSSProperties = {
  marginTop: "12px",
  padding: "14px",
  borderRadius: "10px",
  background: "#f8fafc",
  border: "1px solid #cbd5e1",
};

const editFieldWrapStyle: CSSProperties = {
  display: "grid",
  gap: "4px",
  flex: "1 1 160px",
  minWidth: 0,
};

const fieldLabelStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  color: "#6b7280",
  marginBottom: "8px",
};

const helperTextStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "13px",
  color: "#6b7280",
};

const metaTextStyle: CSSProperties = {
  fontSize: "12px",
  color: "#6b7280",
};

const inputStyle: CSSProperties = {
  flex: "1 1 220px",
  minWidth: 0,
  padding: "9px 12px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  fontSize: "14px",
};

const compactInputStyle: CSSProperties = {
  flex: "0 1 170px",
  minWidth: "130px",
  padding: "9px 10px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  fontSize: "14px",
};

const primaryButtonStyle: CSSProperties = {
  padding: "9px 16px",
  borderRadius: "8px",
  border: "1px solid #111827",
  background: "#111827",
  color: "#ffffff",
  fontWeight: 600,
  fontSize: "14px",
  cursor: "pointer",
};

const secondaryButtonStyle: CSSProperties = {
  padding: "9px 14px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontWeight: 600,
  fontSize: "13px",
  cursor: "pointer",
};

const primarySmallButtonStyle: CSSProperties = {
  padding: "6px 12px",
  borderRadius: "7px",
  border: "1px solid #111827",
  background: "#111827",
  color: "#ffffff",
  fontWeight: 600,
  fontSize: "13px",
  cursor: "pointer",
};

const secondarySmallButtonStyle: CSSProperties = {
  padding: "6px 11px",
  borderRadius: "7px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontWeight: 500,
  fontSize: "13px",
  cursor: "pointer",
};

const dangerSmallButtonStyle: CSSProperties = {
  padding: "6px 11px",
  borderRadius: "7px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  fontWeight: 500,
  fontSize: "13px",
  cursor: "pointer",
};

const pillStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  padding: "2px 8px",
  borderRadius: "999px",
  fontSize: "12px",
  fontWeight: 600,
  border: "1px solid transparent",
};

const countPillStyle: CSSProperties = {
  ...pillStyle,
  background: "#eff6ff",
  color: "#1d4ed8",
  borderColor: "#bfdbfe",
};

const protocolChipStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 500,
  padding: "2px 7px",
  borderRadius: "6px",
  background: "#f3f4f6",
  color: "#374151",
  border: "1px solid #e5e7eb",
};

const chainCheckboxGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(270px, 1fr))",
  gap: "10px",
};

const chainChoiceStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: "10px",
  padding: "10px 12px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  cursor: "pointer",
};

const urlBoxStyle: CSSProperties = {
  marginTop: "12px",
  padding: "10px 12px",
  borderRadius: "8px",
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
};

const dividerStyle: CSSProperties = {
  height: "1px",
  background: "#e5e7eb",
  margin: "16px 0",
};

const errorBoxStyle: CSSProperties = {
  padding: "10px 14px",
  borderRadius: "8px",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "13px",
};

const successBoxStyle: CSSProperties = {
  padding: "10px 14px",
  borderRadius: "8px",
  background: "#ecfdf5",
  border: "1px solid #a7f3d0",
  color: "#065f46",
  fontSize: "13px",
};

const unsavedBadgeStyle: CSSProperties = {
  fontSize: "11px",
  fontWeight: 600,
  padding: "2px 8px",
  borderRadius: "999px",
  background: "#fef3c7",
  color: "#92400e",
  border: "1px solid #fcd34d",
  marginBottom: "8px",
};

const chainAccessActionsStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
  marginTop: "12px",
};
