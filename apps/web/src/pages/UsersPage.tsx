import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { apiFetch, ApiError } from "../api/client";
import {
  createVpnUser,
  deleteVpnUser,
  fetchVpnUsers,
  resolvePublicSubscriptionUrl,
  rotateVpnUserToken,
  summarizeSyncResults,
  syncVpnUser,
  updateVpnUser,
  vpnUsersQueryKey,
  type VpnUser,
} from "../api/users";

type ChainRelayInfo = {
  relayPairId: number;
  applyStatus: string;
  protocols: string[];
  cdnFallbackEnabled: boolean;
};

type ChainHop = {
  position: number;
  vpnProfileId: number;
  vpnProfileLabel: string;
};

type ChainItem = {
  id: number;
  name: string;
  hops: ChainHop[];
  relay?: ChainRelayInfo;
};

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Request failed";
}

function chainStatusBadge(chain: ChainItem): { label: string; bg: string; fg: string; border: string } {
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

function chainRouteLabel(chain: ChainItem): string {
  if (chain.hops.length === 0) return "No servers";
  return chain.hops
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((h) => h.vpnProfileLabel)
    .join(" → ");
}

export default function UsersPage() {
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const [selectedCreateChainIds, setSelectedCreateChainIds] = useState<number[]>([]);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [expandedUrlUserId, setExpandedUrlUserId] = useState<string | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: vpnUsersQueryKey,
    queryFn: fetchVpnUsers,
  });

  const chainsQuery = useQuery({
    queryKey: ["chains"],
    queryFn: () => apiFetch<ChainItem[]>("/api/chains"),
  });

  const chains = chainsQuery.data ?? [];
  const users = usersQuery.data?.users ?? [];

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey }),
      queryClient.invalidateQueries({ queryKey: ["chains"] }),
    ]);
  }

  const createMutation = useMutation({
    mutationFn: () =>
      createVpnUser({
        name: newName.trim(),
        chainIds: selectedCreateChainIds,
      }),
    onSuccess: async (res) => {
      setNewName("");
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
      body: { name?: string; enabled?: boolean; chainIds?: number[] };
    }) => {
      setBusyUserId(userId);
      return updateVpnUser(userId, body);
    },
    onSuccess: async (res) => {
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

  function handleToggleUserChain(user: VpnUser, chainId: number) {
    const hasAccess = user.chainIds.includes(chainId);
    const nextChainIds = hasAccess
      ? user.chainIds.filter((id) => id !== chainId)
      : [...user.chainIds, chainId];
    updateMutation.mutate({ userId: user.id, body: { chainIds: nextChainIds } });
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
      <header style={headerStyle}>
        <div>
          <div style={eyebrowStyle}>Subscriptions &amp; access</div>
          <h1 style={pageTitleStyle}>Users</h1>
          <p style={subtitleStyle}>
            Each user gets one permanent subscription URL. Choose which Chains they can access — all
            protocols from selected chains are combined automatically for Happ, v2rayN, Hiddify,
            Sing-box, and Clash.
          </p>
        </div>
      </header>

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

            return (
              <article key={user.id} className="vm-card" style={cardStyle}>
                <div style={userHeaderStyle}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <h2 style={userNameStyle}>{user.name}</h2>
                    <span
                      style={{
                        ...pillStyle,
                        background: user.enabled ? "#dcfce7" : "#f3f4f6",
                        color: user.enabled ? "#166534" : "#6b7280",
                        borderColor: user.enabled ? "#86efac" : "#d1d5db",
                      }}
                    >
                      {user.enabled ? "Active" : "Disabled"}
                    </span>
                    <span style={countPillStyle}>
                      {user.chainIds.length} {user.chainIds.length === 1 ? "chain" : "chains"}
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

                {showUrl ? (
                  <div style={urlBoxStyle}>
                    <code style={{ wordBreak: "break-all", fontSize: "12px", color: "#111827" }}>
                      {subUrl}
                    </code>
                  </div>
                ) : null}

                <div style={dividerStyle} />

                <div>
                  <div style={fieldLabelStyle}>Chain access</div>
                  {chains.length === 0 ? (
                    <p style={helperTextStyle}>No chains available.</p>
                  ) : (
                    <div className="vm-chain-grid" style={chainCheckboxGridStyle}>
                      {chains.map((chain) => {
                        const checked = user.chainIds.includes(chain.id);
                        const badge = chainStatusBadge(chain);
                        const protocols = chain.relay?.protocols ?? ["Hysteria2", "TUIC", "VLESS Vision"];
                        return (
                          <label
                            key={chain.id}
                            style={{
                              ...chainChoiceStyle,
                              borderColor: checked ? "#111827" : "#e5e7eb",
                              background: checked ? "#f9fafb" : "#ffffff",
                              opacity: isBusy ? 0.65 : 1,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isBusy}
                              onChange={() => handleToggleUserChain(user, chain.id)}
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
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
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
