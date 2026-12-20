import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CSSProperties, FormEvent } from "react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError, apiFetch } from "../api/client";

export type ChainRelayHealth = {
  backboneActive: "v4" | "v6" | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  lastCheckedAt: string | null;
  detail: string | null;
};

export type ChainRelaySummary = {
  relayPairId: number;
  name: string;
  applyStatus: "draft" | "applying" | "applied" | "degraded" | "tearing_down" | "removed" | "error";
  backboneActive: "v4" | "v6" | null;
  health: ChainRelayHealth;
  lastApplyError: string | null;
  lastApplyAt: string | null;
  subscriberCount: number;
  cdnFallbackEnabled: boolean;
  cdnProvider: string | null;
  cdnDeliveryDomain: string | null;
  cdnXhttpPath: string | null;
  protocols: string[];
};

export type RelaySubscriber = {
  id: number;
  displayName: string;
  token: string;
  disabled: boolean;
  hasAmneziawg: boolean;
};

type ChainRelayPanelProps = {
  chainId: number;
  chainName: string;
  entryLabel: string;
  exitLabel: string;
  relay?: ChainRelaySummary;
  onChainUpdated: () => Promise<void> | void;
};

function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

export function statusBadgeInfo(relay?: ChainRelaySummary, isApplying?: boolean): {
  label: string;
  bg: string;
  fg: string;
  border: string;
} {
  if (isApplying || relay?.applyStatus === "applying") {
    return { label: "Applying...", bg: "#eff6ff", fg: "#1d4ed8", border: "#bfdbfe" };
  }
  if (!relay || relay.applyStatus === "draft") {
    return { label: "Not applied", bg: "#f3f4f6", fg: "#374151", border: "#d1d5db" };
  }
  if (relay.applyStatus === "applied") {
    return { label: "Ready", bg: "#ecfdf5", fg: "#065f46", border: "#a7f3d0" };
  }
  if (relay.applyStatus === "degraded") {
    return { label: "Degraded", bg: "#fffbeb", fg: "#92400e", border: "#fde68a" };
  }
  return { label: "Error", bg: "#fef2f2", fg: "#b91c1c", border: "#fecaca" };
}

export function ChainRelayPanel({
  chainId,
  chainName,
  entryLabel,
  exitLabel,
  relay,
  onChainUpdated,
}: ChainRelayPanelProps) {
  const queryClient = useQueryClient();
  const relayPairId = relay?.relayPairId ?? null;

  const [newSubscriberName, setNewSubscriberName] = useState("");
  const [revealedUrls, setRevealedUrls] = useState<Record<number, string>>({});
  const [copiedSubId, setCopiedSubId] = useState<number | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [cdnExpanded, setCdnExpanded] = useState(Boolean(relay?.cdnFallbackEnabled));
  const [cdnEnabled, setCdnEnabled] = useState(Boolean(relay?.cdnFallbackEnabled));
  const [cdnProvider, setCdnProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">(
    (relay?.cdnProvider as "yandex-cdn" | "vk-cdn" | "custom") || "vk-cdn",
  );
  const [cdnDomain, setCdnDomain] = useState(relay?.cdnDeliveryDomain ?? "");
  const [cdnPath, setCdnPath] = useState(relay?.cdnXhttpPath || "/assets/v2/feed");

  useEffect(() => {
    setRevealedUrls({});
    setCopiedSubId(null);
    setActionMessage(null);
    setActionError(null);
    setCdnEnabled(Boolean(relay?.cdnFallbackEnabled));
    setCdnExpanded(Boolean(relay?.cdnFallbackEnabled));
    setCdnProvider((relay?.cdnProvider as "yandex-cdn" | "vk-cdn" | "custom") || "vk-cdn");
    setCdnDomain(relay?.cdnDeliveryDomain ?? "");
    setCdnPath(relay?.cdnXhttpPath || "/assets/v2/feed");
  }, [chainId, relayPairId, relay?.cdnFallbackEnabled, relay?.cdnProvider, relay?.cdnDeliveryDomain, relay?.cdnXhttpPath]);

  const subscribersQuery = useQuery({
    queryKey: ["relay-pairs", relayPairId, "subscribers"],
    queryFn: () =>
      apiFetch<{ subscribers: RelaySubscriber[] }>(`/api/relay-pairs/${relayPairId}/subscribers`),
    enabled: relayPairId !== null,
  });

  async function ensureRelayPairId(): Promise<number> {
    if (relayPairId !== null) {
      return relayPairId;
    }
    const ensured = await apiFetch<{ relayPairId: number }>(`/api/chains/${chainId}/relay`, {
      method: "POST",
      body: {},
    });
    await onChainUpdated();
    return ensured.relayPairId;
  }

  const applyMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      const pairId = await ensureRelayPairId();
      return apiFetch<{ noop?: boolean; note?: string }>(`/api/relay-pairs/${pairId}/apply`, {
        method: "POST",
      });
    },
    onSuccess: async (res) => {
      await onChainUpdated();
      if (relayPairId !== null) {
        await queryClient.invalidateQueries({ queryKey: ["relay-pairs", relayPairId, "subscribers"] });
      }
      setActionMessage(
        res.noop
          ? "Servers are already up to date."
          : res.note ?? "Chain applied successfully. Protocols and subscriptions are live.",
      );
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
      void onChainUpdated();
    },
  });

  const healthMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      if (relayPairId === null) throw new Error("Apply the chain first to check health.");
      return apiFetch<{ health: ChainRelayHealth }>(`/api/relay-pairs/${relayPairId}/health`);
    },
    onSuccess: async () => {
      await onChainUpdated();
      setActionMessage("Health check updated.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const addSubscriberMutation = useMutation({
    mutationFn: async (displayName: string) => {
      setActionError(null);
      setActionMessage(null);
      const pairId = await ensureRelayPairId();
      const created = await apiFetch<{ id: number; token: string }>(
        `/api/relay-pairs/${pairId}/subscribers`,
        {
          method: "POST",
          body: { displayName },
        },
      );
      return { pairId, ...created };
    },
    onSuccess: async ({ pairId }) => {
      setNewSubscriberName("");
      await onChainUpdated();
      await queryClient.invalidateQueries({ queryKey: ["relay-pairs", pairId, "subscribers"] });
      setActionMessage("Subscriber added.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const rotateSubscriberMutation = useMutation({
    mutationFn: async (subId: number) => {
      setActionError(null);
      if (relayPairId === null) throw new Error("Relay pair not initialized.");
      return apiFetch<{ token: string }>(
        `/api/relay-pairs/${relayPairId}/subscribers/${subId}/rotate-token`,
        { method: "POST" },
      );
    },
    onSuccess: async (_data, subId) => {
      setRevealedUrls((prev) => {
        const next = { ...prev };
        delete next[subId];
        return next;
      });
      if (relayPairId !== null) {
        await queryClient.invalidateQueries({ queryKey: ["relay-pairs", relayPairId, "subscribers"] });
      }
      setActionMessage("Subscription link rotated.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const deleteSubscriberMutation = useMutation({
    mutationFn: async (subId: number) => {
      setActionError(null);
      if (relayPairId === null) throw new Error("Relay pair not initialized.");
      return apiFetch<{ ok: true }>(`/api/relay-pairs/${relayPairId}/subscribers/${subId}`, {
        method: "DELETE",
      });
    },
    onSuccess: async (_data, subId) => {
      setRevealedUrls((prev) => {
        const next = { ...prev };
        delete next[subId];
        return next;
      });
      await onChainUpdated();
      if (relayPairId !== null) {
        await queryClient.invalidateQueries({ queryKey: ["relay-pairs", relayPairId, "subscribers"] });
      }
      setActionMessage("Subscriber removed.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const saveCdnMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      if (cdnEnabled && !cdnDomain.trim()) {
        throw new Error("Enter a delivery domain when Whitelist / CDN bypass is enabled.");
      }
      return apiFetch<{ relayPairId: number }>(`/api/chains/${chainId}/relay`, {
        method: "POST",
        body: {
          cdnFallback: cdnEnabled
            ? {
                enabled: true,
                provider: cdnProvider,
                deliveryDomain: cdnDomain.trim(),
                xhttpPath: cdnPath.trim() || "/assets/v2/feed",
              }
            : { enabled: false },
        },
      });
    },
    onSuccess: async () => {
      await onChainUpdated();
      setActionMessage(
        cdnEnabled
          ? "Whitelist / CDN bypass saved. Click Apply to update servers and subscriptions."
          : "Whitelist / CDN bypass disabled. Click Apply to update servers and subscriptions.",
      );
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  async function handleCopySubscriptionUrl(subId: number) {
    if (relayPairId === null) return;
    setActionError(null);
    try {
      const res = await apiFetch<{ subscriptionUrl: string }>(
        `/api/relay-pairs/${relayPairId}/subscribers/${subId}/subscription-url`,
      );
      setRevealedUrls((prev) => ({ ...prev, [subId]: res.subscriptionUrl }));
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.subscriptionUrl);
        setCopiedSubId(subId);
        setTimeout(() => {
          setCopiedSubId((cur) => (cur === subId ? null : cur));
        }, 2500);
      }
    } catch (err) {
      setActionError(getErrorMessage(err));
    }
  }

  function handleAddSubscriber(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = newSubscriberName.trim();
    if (!trimmed) return;
    addSubscriberMutation.mutate(trimmed);
  }

  const badge = statusBadgeInfo(relay, applyMutation.isPending);
  const protocols = relay?.protocols ?? ["Hysteria2", "TUIC", "VLESS Vision"];
  const subscribers = subscribersQuery.data?.subscribers ?? [];
  const backboneHealthy =
    relay?.health.backboneV4Healthy === true || relay?.health.backboneV6Healthy === true;
  const backboneUnhealthy =
    relay?.health.backboneV4Healthy === false && relay?.health.backboneV6Healthy !== true;

  return (
    <section style={panelCardStyle} data-testid="chain-relay-panel">
      <div style={topRowStyle}>
        <div>
          <div style={eyebrowStyle}>Multi-hop chain · {entryLabel} → {exitLabel}</div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginTop: "4px" }}>
            <h2 style={titleStyle}>{chainName}</h2>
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
            {backboneHealthy ? (
              <span style={{ ...pillStyle, background: "#ecfdf5", color: "#065f46", borderColor: "#a7f3d0" }}>
                Backbone OK {relay?.backboneActive ? `(${relay.backboneActive.toUpperCase()})` : ""}
              </span>
            ) : backboneUnhealthy ? (
              <span style={{ ...pillStyle, background: "#fef2f2", color: "#b91c1c", borderColor: "#fecaca" }}>
                Backbone issue
              </span>
            ) : null}
          </div>
          <div style={protocolRowStyle}>
            {protocols.map((proto) => (
              <span key={proto} style={protocolChipStyle}>
                {proto}
              </span>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          {relayPairId !== null ? (
            <button
              type="button"
              disabled={healthMutation.isPending || applyMutation.isPending}
              onClick={() => healthMutation.mutate()}
              style={secondaryButtonStyle}
            >
              {healthMutation.isPending ? "Checking..." : "Check health"}
            </button>
          ) : null}
          <button
            type="button"
            disabled={applyMutation.isPending}
            onClick={() => applyMutation.mutate()}
            style={primaryButtonStyle}
          >
            {applyMutation.isPending
              ? "Applying..."
              : relay?.applyStatus === "applied"
                ? "Re-apply"
                : "Apply chain"}
          </button>
        </div>
      </div>

      {relay?.lastApplyAt ? (
        <div style={metaTextStyle}>Last applied: {relay.lastApplyAt}</div>
      ) : null}

      {relay?.lastApplyError ? (
        <div style={errorBoxStyle}>Last apply error: {relay.lastApplyError}</div>
      ) : null}
      {actionError ? <div style={errorBoxStyle}>{actionError}</div> : null}
      {actionMessage ? <div style={successBoxStyle}>{actionMessage}</div> : null}

      <div style={dividerStyle} />

      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "12px", flexWrap: "wrap" }}>
          <div>
            <h3 style={subTitleStyle}>Subscribers &amp; subscriptions</h3>
            <p style={helperStyle}>
              One link gives Hysteria2, TUIC, and VLESS Reality Vision (plus CDN Bypass when enabled) for Happ, v2rayN, Hiddify, Sing-box, and Clash.
            </p>
          </div>
        </div>

        <form onSubmit={handleAddSubscriber} style={addSubFormStyle}>
          <input
            type="text"
            placeholder="Subscriber name (e.g. phone, laptop)"
            value={newSubscriberName}
            onChange={(e) => setNewSubscriberName(e.target.value)}
            style={inputStyle}
          />
          <button
            type="submit"
            disabled={addSubscriberMutation.isPending || !newSubscriberName.trim()}
            style={primaryButtonStyle}
          >
            {addSubscriberMutation.isPending ? "Adding..." : "Add subscriber"}
          </button>
        </form>

        {relayPairId === null ? (
          <div style={emptySubStyle}>
            No subscribers yet. Add one above or click <strong>Apply chain</strong> to provision servers.
          </div>
        ) : subscribersQuery.isPending ? (
          <div style={emptySubStyle}>Loading subscribers...</div>
        ) : subscribers.length === 0 ? (
          <div style={emptySubStyle}>No subscribers yet. Add one above to get a subscription link.</div>
        ) : (
          <div style={{ display: "grid", gap: "10px", marginTop: "12px" }}>
            {subscribers.map((sub) => {
              const revealedUrl = revealedUrls[sub.id];
              return (
                <div key={sub.id} style={subRowStyle}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontWeight: 600, color: "#111827" }}>{sub.displayName}</span>
                      {sub.disabled ? (
                        <span style={{ ...pillStyle, background: "#f3f4f6", color: "#6b7280", borderColor: "#d1d5db" }}>
                          Disabled
                        </span>
                      ) : null}
                    </div>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={() => void handleCopySubscriptionUrl(sub.id)}
                        style={primarySmallButtonStyle}
                      >
                        {copiedSubId === sub.id ? "Copied!" : "Copy subscription URL"}
                      </button>
                      <button
                        type="button"
                        disabled={rotateSubscriberMutation.isPending}
                        onClick={() => {
                          if (window.confirm(`Rotate subscription link for "${sub.displayName}"? The old link will stop working.`)) {
                            rotateSubscriberMutation.mutate(sub.id);
                          }
                        }}
                        style={secondarySmallButtonStyle}
                      >
                        Rotate link
                      </button>
                      <button
                        type="button"
                        disabled={deleteSubscriberMutation.isPending}
                        onClick={() => {
                          if (window.confirm(`Remove subscriber "${sub.displayName}"?`)) {
                            deleteSubscriberMutation.mutate(sub.id);
                          }
                        }}
                        style={dangerSmallButtonStyle}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {revealedUrl ? (
                    <div style={urlBoxStyle}>
                      <code style={{ wordBreak: "break-all", fontSize: "12px", color: "#111827" }}>
                        {revealedUrl}
                      </code>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div style={dividerStyle} />

      <div>
        <button
          type="button"
          onClick={() => setCdnExpanded((v) => !v)}
          style={collapseToggleStyle}
        >
          <span>{cdnExpanded ? "▾" : "▸"} Whitelist / CDN bypass (Обход БС)</span>
          <span style={{ fontSize: "12px", color: cdnEnabled ? "#065f46" : "#6b7280", fontWeight: 500 }}>
            {relay?.cdnFallbackEnabled ? `Enabled (${relay.cdnDeliveryDomain})` : "Optional · Off"}
          </span>
        </button>

        {cdnExpanded ? (
          <div style={cdnBodyStyle}>
            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "14px", fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={cdnEnabled}
                onChange={(e) => setCdnEnabled(e.target.checked)}
              />
              Enable CDN bypass fallback in subscriptions
            </label>

            {cdnEnabled ? (
              <div style={cdnFieldsGridStyle}>
                <label style={fieldLabelStyle}>
                  Delivery domain
                  <input
                    type="text"
                    placeholder="cdn.example.com"
                    value={cdnDomain}
                    onChange={(e) => setCdnDomain(e.target.value)}
                    style={inputStyle}
                  />
                </label>
                <label style={fieldLabelStyle}>
                  Provider
                  <select
                    value={cdnProvider}
                    onChange={(e) => setCdnProvider(e.target.value as "yandex-cdn" | "vk-cdn" | "custom")}
                    style={inputStyle}
                  >
                    <option value="vk-cdn">VK CDN</option>
                    <option value="yandex-cdn">Yandex CDN</option>
                    <option value="custom">Custom CDN</option>
                  </select>
                </label>
                <label style={fieldLabelStyle}>
                  XHTTP path
                  <input
                    type="text"
                    placeholder="/assets/v2/feed"
                    value={cdnPath}
                    onChange={(e) => setCdnPath(e.target.value)}
                    style={inputStyle}
                  />
                </label>
              </div>
            ) : null}

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                disabled={saveCdnMutation.isPending}
                onClick={() => saveCdnMutation.mutate()}
                style={secondaryButtonStyle}
              >
                {saveCdnMutation.isPending ? "Saving..." : "Save CDN settings"}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div style={footerRowStyle}>
        <span style={metaTextStyle}>
          Entry &amp; exit servers, Reality keys, and multi-protocol configs are managed automatically.
        </span>
        <Link to="/relays" style={advancedLinkStyle}>
          Advanced relay settings →
        </Link>
      </div>
    </section>
  );
}

const panelCardStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: "16px",
  padding: "24px",
  boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
  display: "grid",
  gap: "16px",
};

const topRowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
  flexWrap: "wrap",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  color: "#6b7280",
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: "20px",
  fontWeight: 700,
  color: "#111827",
};

const subTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: "16px",
  fontWeight: 600,
  color: "#111827",
};

const helperStyle: CSSProperties = {
  margin: "4px 0 0",
  fontSize: "13px",
  color: "#6b7280",
};

const metaTextStyle: CSSProperties = {
  fontSize: "12px",
  color: "#6b7280",
};

const pillStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  padding: "2px 10px",
  borderRadius: "999px",
  fontSize: "12px",
  fontWeight: 600,
  border: "1px solid transparent",
};

const protocolRowStyle: CSSProperties = {
  display: "flex",
  gap: "6px",
  flexWrap: "wrap",
  marginTop: "10px",
};

const protocolChipStyle: CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  color: "#374151",
  background: "#f3f4f6",
  borderRadius: "6px",
  padding: "2px 8px",
};

const dividerStyle: CSSProperties = {
  height: "1px",
  background: "#e5e7eb",
};

const addSubFormStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  marginTop: "12px",
  flexWrap: "wrap",
};

const inputStyle: CSSProperties = {
  flex: "1 1 220px",
  minWidth: 0,
  padding: "9px 12px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  fontSize: "14px",
  background: "#ffffff",
  color: "#111827",
};

const emptySubStyle: CSSProperties = {
  marginTop: "12px",
  padding: "14px",
  borderRadius: "10px",
  background: "#f9fafb",
  border: "1px dashed #d1d5db",
  fontSize: "13px",
  color: "#4b5563",
};

const subRowStyle: CSSProperties = {
  padding: "12px 14px",
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
  display: "grid",
  gap: "8px",
};

const urlBoxStyle: CSSProperties = {
  padding: "8px 10px",
  borderRadius: "8px",
  background: "#ffffff",
  border: "1px solid #e5e7eb",
};

const collapseToggleStyle: CSSProperties = {
  width: "100%",
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
  color: "#111827",
  fontSize: "14px",
  fontWeight: 600,
  cursor: "pointer",
};

const cdnBodyStyle: CSSProperties = {
  marginTop: "12px",
  padding: "14px",
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#ffffff",
  display: "grid",
  gap: "12px",
};

const cdnFieldsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: "10px",
};

const fieldLabelStyle: CSSProperties = {
  display: "grid",
  gap: "6px",
  fontSize: "13px",
  fontWeight: 500,
  color: "#374151",
};

const errorBoxStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "13px",
};

const successBoxStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  background: "#ecfdf5",
  border: "1px solid #a7f3d0",
  color: "#065f46",
  fontSize: "13px",
};

const footerRowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: "12px",
  flexWrap: "wrap",
  paddingTop: "4px",
};

const advancedLinkStyle: CSSProperties = {
  fontSize: "13px",
  fontWeight: 500,
  color: "#4b5563",
  textDecoration: "none",
};

const primaryButtonStyle: CSSProperties = {
  padding: "9px 16px",
  borderRadius: "10px",
  border: "none",
  background: "#111827",
  color: "#ffffff",
  fontSize: "14px",
  fontWeight: 600,
  cursor: "pointer",
};

const secondaryButtonStyle: CSSProperties = {
  padding: "9px 14px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontSize: "14px",
  fontWeight: 500,
  cursor: "pointer",
};

const primarySmallButtonStyle: CSSProperties = {
  padding: "6px 12px",
  borderRadius: "8px",
  border: "none",
  background: "#111827",
  color: "#ffffff",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
};

const secondarySmallButtonStyle: CSSProperties = {
  padding: "6px 10px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontSize: "13px",
  fontWeight: 500,
  cursor: "pointer",
};

const dangerSmallButtonStyle: CSSProperties = {
  padding: "6px 10px",
  borderRadius: "8px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: "13px",
  fontWeight: 500,
  cursor: "pointer",
};
