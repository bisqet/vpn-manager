import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CSSProperties, FormEvent } from "react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { cdnEndpointsQueryKey, fetchCdnEndpoints } from "../api/cdnEndpoints";
import { ApiError, apiFetch } from "../api/client";
import { CdnBypassChainEditor } from "./CdnBypassChainEditor";
import { LegacyConversionPanel } from "./LegacyConversionPanel";
import { ChainSegmentTunnelPanel, DistributedProfileStatsPanel } from "./ChainObservabilityPanels";
import {
  createVpnUser,
  fetchVpnUsers,
  resolvePublicSubscriptionUrl,
  summarizeSyncResults,
  updateVpnUser,
  vpnUsersQueryKey,
  type VpnUser,
} from "../api/users";

export type ChainRelayHealth = {
  backboneActive: "v4" | "v6" | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  lastCheckedAt: string | null;
  detail: string | null;
};

export type BackboneChainStatus = {
  active_tier: string | null;
  effective_backbone_mode?: "auto" | "free" | "censored" | null;
  auto_regime?: {
    regime: "FREE_PREFERRED" | "CENSORED_LATCHED";
    free_clean_probe_streak: number;
    latch_backoff_level: number;
    suggest_pin_server_censored: boolean;
  } | null;
  status: "healthy" | "degraded" | "cdn_fallback" | "outage" | "unknown";
  ongoing_outage: boolean;
  last_probe_at: string | null;
  last_latency_ms: number | null;
  uptime_24h_pct: number | null;
  uptime_7d_pct: number | null;
  outage_count_24h: number;
  downtime_seconds_24h: number;
  outage_count_7d: number;
  downtime_seconds_7d: number;
  recent_events: {
    ts: string;
    type: string;
    tier?: string;
    from_tier?: string;
    to_tier?: string;
    duration_s?: number;
    resolved_by?: string;
    reason?: string;
  }[];
  dynamic_tier_rank: string[];
  tier_stability: {
    tier: string;
    rank: number;
    score: number;
    probe_ok: number;
    probe_fail: number;
    active_failures: number;
    latency_ewma_ms: number | null;
    last_fail_at: string | null;
  }[];
  timeline_24h?: BackboneTimelineBucket[];
};

export type BackboneTimelineBucket = {
  start_ts: string;
  end_ts: string;
  status: "ok" | "outage" | "no_data";
  downtime_s: number;
  outages: number;
};

const timelineColors: Record<BackboneTimelineBucket["status"], string> = {
  ok: "#10b981",
  outage: "#f43f5e",
  no_data: "#e5e7eb",
};

function hhmm(iso: string): string {
  const d = new Date(iso);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

export function formatBackboneTimelineBucketLabel(b: BackboneTimelineBucket): string {
  const range = `${hhmm(b.start_ts)}–${hhmm(b.end_ts)} · `;
  if (b.status === "ok") return range + "OK";
  if (b.status === "outage") {
    const outageWord = b.outages === 1 ? "outage" : "outages";
    return `${range}Downtime: ${b.downtime_s}s (${b.outages} ${outageWord})`;
  }
  return range + "No data";
}

export function BackboneTimelineBar({ buckets }: { buckets: BackboneTimelineBucket[] }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const idx = selected ?? hovered;
  const b = idx !== null ? buckets[idx] : undefined;
  const detailLabel = b ? formatBackboneTimelineBucketLabel(b) : "\u00a0";
  return (
    <div style={{ marginTop: "6px", maxWidth: "100%" }}>
      <div style={{ display: "flex", gap: "2px", height: "22px", width: "100%" }}>
        {buckets.map((bk, i) => (
          <button
            key={bk.start_ts}
            type="button"
            aria-label={hhmm(bk.start_ts) + " " + bk.status}
            onClick={() => setSelected(selected === i ? null : i)}
            onMouseEnter={() => setHovered(i)}
            onMouseLeave={() => setHovered(null)}
            style={{
              flex: "1 1 0",
              minWidth: 0,
              padding: 0,
              border: "none",
              borderRadius: "2px",
              cursor: "pointer",
              background: timelineColors[bk.status],
              boxShadow: idx === i ? "inset 0 0 0 2px #111827" : "none",
            }}
          />
        ))}
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: "11px",
          color: "#9ca3af",
          marginTop: "2px",
        }}
      >
        <span>24h ago</span>
        <span>Now</span>
      </div>
      <div
        role="status"
        aria-live="polite"
        style={{
          fontSize: "12px",
          color: b ? "#374151" : "transparent",
          marginTop: "2px",
          minHeight: "18px",
          lineHeight: "18px",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {detailLabel}
      </div>
    </div>
  );
}

export type ChainRelaySummary = {
  relayPairId: number;
  name: string;
  applyStatus: "draft" | "applying" | "applied" | "degraded" | "tearing_down" | "removed" | "error";
  backboneActive: "v4" | "v6" | null;
  health: ChainRelayHealth;
  lastApplyError: string | null;
  lastApplyAt: string | null;
  stoppedAt: string | null;
  stopIncomplete?: boolean;
  subscriberCount: number;
  cdnFallbackEnabled: boolean;
  cdnProvider: string | null;
  cdnDeliveryDomain: string | null;
  cdnXhttpPath: string | null;
  cdnEndpointId: number | null;
  profileNamePrefix?: string;
  xrealityEntryPort?: number;
  sidecarTls?: {
    verified: boolean;
    domain: string | null;
    certPath: string | null;
    keyPath: string | null;
    entryCertPath: string | null;
    entryKeyPath: string | null;
  };
  protocols: string[];
  shareBackbone?: boolean | null;
  backboneNetworkMode?: "inherit" | "auto" | "free" | "censored";
  effectiveBackboneMode?: "auto" | "free" | "censored";
  pairNamespace?: string | null;
  allocatedPorts?: {
    entry: Record<string, number>;
    exit: Record<string, number>;
  } | null;
  legacyConversionActive?: boolean;
  sni443?: {
    enabled: boolean;
    allocated: Record<string, string>;
    entryFrontEnabled: boolean;
  };
};

type ChainRelayPanelProps = {
  chainId: number;
  chainName: string;
  hopCount: number;
  entryLabel: string;
  exitLabel: string;
  entryProfileId?: number | null;
  exitProfileId?: number | null;
  exitHost?: string;
  relay?: ChainRelaySummary;
  onChainUpdated: () => Promise<void> | void;
  /** Chain detail view: header already shows last apply error. */
  viewMode?: boolean;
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
  if (relay?.stoppedAt) {
    return { label: "Stopped", bg: "#f3f4f6", fg: "#4b5563", border: "#9ca3af" };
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

export type TlsCertPaths = { certPath: string; keyPath: string; entryCertPath: string; entryKeyPath: string };

/** Standard cert/key locations this panel provisions for a verified TLS domain. */
export function deriveTlsCertPaths(domain: string): TlsCertPaths {
  const d = domain.trim();
  if (!d) return { certPath: "", keyPath: "", entryCertPath: "", entryKeyPath: "" };
  return {
    certPath: "/etc/vpn-relay/certs/" + d + "/fullchain.pem",
    keyPath: "/etc/vpn-relay/certs/" + d + "/privkey.pem",
    entryCertPath: "/etc/letsencrypt/live/" + d + "/fullchain.pem",
    entryKeyPath: "/etc/letsencrypt/live/" + d + "/privkey.pem",
  };
}

/** True when stored paths are custom (non-empty and different from the auto-derived ones). */
export function hasCustomTlsPaths(domain: string, paths: TlsCertPaths): boolean {
  const auto = deriveTlsCertPaths(domain);
  const keys: (keyof TlsCertPaths)[] = ["certPath", "keyPath", "entryCertPath", "entryKeyPath"];
  if (keys.every((k) => !paths[k].trim())) return false;
  return keys.some((k) => paths[k].trim() !== auto[k]);
}

export function ChainRelayPanel({
  chainId,
  chainName,
  hopCount,
  entryLabel,
  exitLabel,
  entryProfileId = null,
  exitProfileId = null,
  exitHost = "",
  relay,
  onChainUpdated,
  viewMode = false,
}: ChainRelayPanelProps) {
  const queryClient = useQueryClient();
  const relayPairId = relay?.relayPairId ?? null;

  const [newUserName, setNewUserName] = useState("");
  const [selectedExistingUserId, setSelectedExistingUserId] = useState("");
  const [revealedUserId, setRevealedUserId] = useState<string | null>(null);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [cdnExpanded, setCdnExpanded] = useState(false);
  const [cdnEndpointId, setCdnEndpointId] = useState<number | "">(relay?.cdnEndpointId ?? "");
  const [cdnEnabled, setCdnEnabled] = useState(Boolean(relay?.cdnFallbackEnabled));
  const [cdnProvider, setCdnProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">(
    (relay?.cdnProvider as "yandex-cdn" | "vk-cdn" | "custom") || "vk-cdn",
  );
  const [cdnDomain, setCdnDomain] = useState(relay?.cdnDeliveryDomain ?? "");
  const [cdnPath, setCdnPath] = useState(relay?.cdnXhttpPath || "/assets/v2/feed");

  const [tlsExpanded, setTlsExpanded] = useState(false);
  const [profilePrefix, setProfilePrefix] = useState(relay?.profileNamePrefix || "De-frankfurt");
  const [shareBackbone, setShareBackbone] = useState(relay?.shareBackbone !== false);
  const [sni443Enabled, setSni443Enabled] = useState(Boolean(relay?.sni443?.enabled));
  const [backboneNetworkMode, setBackboneNetworkMode] = useState<
    "inherit" | "auto" | "free" | "censored"
  >(relay?.backboneNetworkMode ?? "inherit");
  const [xrealityPort, setXrealityPort] = useState(String(relay?.xrealityEntryPort ?? 2083));
  const [tlsVerified, setTlsVerified] = useState(Boolean(relay?.sidecarTls?.verified));
  const [tlsDomain, setTlsDomain] = useState(relay?.sidecarTls?.domain ?? "");
  const [tlsCertPath, setTlsCertPath] = useState(relay?.sidecarTls?.certPath ?? "");
  const [tlsKeyPath, setTlsKeyPath] = useState(relay?.sidecarTls?.keyPath ?? "");
  const [tlsEntryCertPath, setTlsEntryCertPath] = useState(relay?.sidecarTls?.entryCertPath ?? "");
  const [tlsEntryKeyPath, setTlsEntryKeyPath] = useState(relay?.sidecarTls?.entryKeyPath ?? "");
  const loadedTlsPaths = (): TlsCertPaths => ({
    certPath: relay?.sidecarTls?.certPath ?? "",
    keyPath: relay?.sidecarTls?.keyPath ?? "",
    entryCertPath: relay?.sidecarTls?.entryCertPath ?? "",
    entryKeyPath: relay?.sidecarTls?.entryKeyPath ?? "",
  });
  const [tlsCustomPaths, setTlsCustomPaths] = useState(() =>
    hasCustomTlsPaths(relay?.sidecarTls?.domain ?? "", loadedTlsPaths()),
  );
  const [tlsAdvancedOpen, setTlsAdvancedOpen] = useState(false);

  const applyTlsPaths = (p: TlsCertPaths) => {
    setTlsCertPath(p.certPath);
    setTlsKeyPath(p.keyPath);
    setTlsEntryCertPath(p.entryCertPath);
    setTlsEntryKeyPath(p.entryKeyPath);
  };
  const handleTlsDomainChange = (value: string) => {
    setTlsDomain(value);
    if (!tlsCustomPaths) applyTlsPaths(deriveTlsCertPaths(value));
  };
  const editTlsPath = (setter: (v: string) => void, value: string) => {
    setter(value);
    setTlsCustomPaths(true);
  };
  const resetTlsPaths = () => {
    setTlsCustomPaths(false);
    applyTlsPaths(deriveTlsCertPaths(tlsDomain));
  };

  useEffect(() => {
    setRevealedUserId(null);
    setCopiedUserId(null);
    setSelectedExistingUserId("");
    setActionMessage(null);
    setActionError(null);
    setCdnEndpointId(relay?.cdnEndpointId ?? "");
    setCdnEnabled(Boolean(relay?.cdnFallbackEnabled));
    setCdnProvider((relay?.cdnProvider as "yandex-cdn" | "vk-cdn" | "custom") || "vk-cdn");
    setCdnDomain(relay?.cdnDeliveryDomain ?? "");
    setCdnPath(relay?.cdnXhttpPath || "/assets/v2/feed");
    setProfilePrefix(relay?.profileNamePrefix || "De-frankfurt");
    setShareBackbone(relay?.shareBackbone !== false);
    setSni443Enabled(Boolean(relay?.sni443?.enabled));
    setBackboneNetworkMode(relay?.backboneNetworkMode ?? "inherit");
    setXrealityPort(String(relay?.xrealityEntryPort ?? 2083));
    setTlsVerified(Boolean(relay?.sidecarTls?.verified));
    setTlsDomain(relay?.sidecarTls?.domain ?? "");
    setTlsCertPath(relay?.sidecarTls?.certPath ?? "");
    setTlsKeyPath(relay?.sidecarTls?.keyPath ?? "");
    setTlsEntryCertPath(relay?.sidecarTls?.entryCertPath ?? "");
    setTlsEntryKeyPath(relay?.sidecarTls?.entryKeyPath ?? "");
    setTlsCustomPaths(hasCustomTlsPaths(relay?.sidecarTls?.domain ?? "", loadedTlsPaths()));
    setTlsAdvancedOpen(false);
  }, [chainId, relayPairId, relay?.cdnEndpointId, relay?.cdnFallbackEnabled, relay?.cdnProvider, relay?.cdnDeliveryDomain, relay?.cdnXhttpPath, relay?.profileNamePrefix, relay?.xrealityEntryPort, relay?.sidecarTls?.verified, relay?.sidecarTls?.domain, relay?.sidecarTls?.certPath, relay?.sidecarTls?.keyPath, relay?.sidecarTls?.entryCertPath, relay?.sidecarTls?.entryKeyPath]);

  const cdnEndpointsQuery = useQuery({
    queryKey: cdnEndpointsQueryKey,
    queryFn: async () => (await fetchCdnEndpoints()).endpoints,
  });

  const usersQuery = useQuery({
    queryKey: vpnUsersQueryKey,
    queryFn: fetchVpnUsers,
  });

  const allUsers = usersQuery.data?.users ?? [];
  const assignedUsers = allUsers.filter((u) => u.chainIds.includes(chainId));
  const unassignedUsers = allUsers.filter((u) => !u.chainIds.includes(chainId));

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

  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopWarnings, setStopWarnings] = useState<string[]>([]);
  const [stopSharedChains, setStopSharedChains] = useState<string[]>([]);

  const stopMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      const pairId = await ensureRelayPairId();
      return apiFetch<{ warnings?: string[]; sharedChains?: string[] }>(`/api/relay-pairs/${pairId}/stop`, {
        method: "POST",
      });
    },
    onSuccess: async (res) => {
      setStopConfirmOpen(false);
      setStopWarnings(res.warnings ?? []);
      await onChainUpdated();
      setActionMessage("Chain stopped. Traffic on owned relay units is disabled.");
    },
    onError: (err) => {
      setStopConfirmOpen(false);
      setActionError(getErrorMessage(err));
      void onChainUpdated();
    },
  });

  const startMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      const pairId = await ensureRelayPairId();
      return apiFetch(`/api/relay-pairs/${pairId}/start`, { method: "POST" });
    },
    onSuccess: async () => {
      setStopWarnings([]);
      await onChainUpdated();
      await queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey });
      setActionMessage("Chain started and re-applied.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
      void onChainUpdated();
    },
  });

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
      await queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey });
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

  const backboneStatusQuery = useQuery({
    queryKey: ["relay-backbone-status", relayPairId],
    enabled: relayPairId !== null && relay?.applyStatus === "applied",
    staleTime: 60_000,
    queryFn: async () => {
      if (relayPairId === null) throw new Error("missing relay pair");
      return apiFetch<{ status: BackboneChainStatus }>(`/api/relay-pairs/${relayPairId}/backbone-status`);
    },
  });

  const backboneRefreshMutation = useMutation({
    mutationFn: async () => {
      if (relayPairId === null) throw new Error("missing relay pair");
      return apiFetch<{ status: BackboneChainStatus }>(
        `/api/relay-pairs/${relayPairId}/backbone-status?refresh=1`,
      );
    },
    onSuccess: (res) => {
      queryClient.setQueryData(["relay-backbone-status", relayPairId], res);
    },
    onError: (err) => setActionError(getErrorMessage(err)),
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

  const addUserMutation = useMutation({
    mutationFn: async (name: string) => {
      setActionError(null);
      setActionMessage(null);
      await ensureRelayPairId();
      return createVpnUser({ name, chainIds: [chainId] });
    },
    onSuccess: async (res) => {
      setNewUserName("");
      await onChainUpdated();
      await queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey });
      const syncNote = summarizeSyncResults(res.syncResults);
      setActionMessage(
        syncNote
          ? `User "${res.user.name}" added (${syncNote}).`
          : `User "${res.user.name}" added.`,
      );
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const toggleUserAccessMutation = useMutation({
    mutationFn: async ({ user, grant }: { user: VpnUser; grant: boolean }) => {
      setActionError(null);
      setActionMessage(null);
      if (grant) {
        await ensureRelayPairId();
      }
      const nextChainIds = grant
        ? [...user.chainIds, chainId]
        : user.chainIds.filter((id) => id !== chainId);
      return updateVpnUser(user.id, { chainIds: nextChainIds });
    },
    onSuccess: async (res, vars) => {
      setSelectedExistingUserId("");
      await onChainUpdated();
      await queryClient.invalidateQueries({ queryKey: vpnUsersQueryKey });
      const syncNote = summarizeSyncResults(res.syncResults);
      const verb = vars.grant ? "Granted access to" : "Revoked access for";
      setActionMessage(
        syncNote
          ? `${verb} "${res.user.name}" (${syncNote}).`
          : `${verb} "${res.user.name}".`,
      );
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const saveTlsProfilesMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      const pairId = await ensureRelayPairId();
      const parsedPort = Number.parseInt(xrealityPort.trim(), 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error("XHTTP REALITY entry port must be a valid port (1-65535).");
      }
      if (tlsVerified && !tlsDomain.trim()) {
        throw new Error("Enter a TLS domain when Verified TLS is enabled.");
      }
      return apiFetch(`/api/relay-pairs/${pairId}/tls-profiles`, {
        method: "PATCH",
        body: {
          profileNamePrefix: profilePrefix.trim() || "De-frankfurt",
          shareBackbone,
          backboneNetworkMode,
          xrealityEntryPort: parsedPort,
          sni443: { enabled: sni443Enabled },
          sidecarTls: {
            verified: tlsVerified,
            domain: tlsDomain.trim(),
            ...(tlsCustomPaths
              ? {
                  certPath: tlsCertPath.trim(),
                  keyPath: tlsKeyPath.trim(),
                  entryCertPath: tlsEntryCertPath.trim(),
                  entryKeyPath: tlsEntryKeyPath.trim(),
                }
              : deriveTlsCertPaths(tlsDomain)),
          },
        },
      });
    },
    onSuccess: async () => {
      await onChainUpdated();
      setActionMessage("TLS & profile settings saved. Click Apply to update entry/exit configs and subscriptions.");
    },
    onError: (err) => {
      setActionError(getErrorMessage(err));
    },
  });

  const saveCdnMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      setActionMessage(null);
      const usingDedicated = cdnEndpointId !== "";
      if (!usingDedicated && cdnEnabled && !cdnDomain.trim()) {
        throw new Error("Enter a delivery domain when Whitelist / CDN bypass is enabled.");
      }
      return apiFetch<{ relayPairId: number }>(`/api/chains/${chainId}/relay`, {
        method: "POST",
        body: {
          cdnEndpointId: usingDedicated ? Number(cdnEndpointId) : null,
          cdnFallback: usingDedicated
            ? { enabled: false }
            : cdnEnabled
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
      await queryClient.invalidateQueries({ queryKey: ["cdn-domains"] });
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

  function handleAddUser(event: FormEvent) {
    event.preventDefault();
    const trimmed = newUserName.trim();
    if (!trimmed || addUserMutation.isPending) return;
    addUserMutation.mutate(trimmed);
  }

  function handleGrantExistingUser() {
    const user = unassignedUsers.find((u) => u.id === selectedExistingUserId);
    if (!user || toggleUserAccessMutation.isPending) return;
    toggleUserAccessMutation.mutate({ user, grant: true });
  }

  async function handleCopySubscriptionUrl(user: VpnUser) {
    const url = resolvePublicSubscriptionUrl(user);
    setRevealedUserId(user.id);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      }
      setCopiedUserId(user.id);
      setTimeout(() => {
        setCopiedUserId((cur) => (cur === user.id ? null : cur));
      }, 2000);
    } catch {
      setActionMessage("Subscription URL shown below — copy it manually.");
    }
  }

  const badge = statusBadgeInfo(relay, applyMutation.isPending);
  const protocols = relay?.protocols ?? ["Hysteria2", "TUIC", "VLESS Vision"];
  const backboneHealthy =
    relay?.health.backboneV4Healthy === true || relay?.health.backboneV6Healthy === true;
  const backboneUnhealthy =
    relay?.health.backboneV4Healthy === false &&
    (relay?.health.backboneV6Healthy === false || relay?.health.backboneV6Healthy === null);

  return (
    <section style={panelCardStyle}>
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
          {relayPairId !== null && relay?.applyStatus === "applied" ? (
            backboneStatusQuery.data?.status ? (
              <div style={{ marginTop: "10px", fontSize: "13px", color: "#374151", lineHeight: 1.5 }}>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <strong>Backbone tier:</strong>
                  <code>{backboneStatusQuery.data.status.active_tier ?? "—"}</code>
                  {backboneStatusQuery.data.status.effective_backbone_mode ? (
                    <span style={pillStyle}>
                      Mode {backboneStatusQuery.data.status.effective_backbone_mode}
                    </span>
                  ) : null}
                  {backboneStatusQuery.data.status.auto_regime ? (
                    <span style={pillStyle}>
                      {backboneStatusQuery.data.status.auto_regime.regime === "CENSORED_LATCHED"
                        ? `Censored latched · streak ${backboneStatusQuery.data.status.auto_regime.free_clean_probe_streak}`
                        : "Free preferred"}
                    </span>
                  ) : null}
                  <span style={pillStyle}>
                    {backboneStatusQuery.data.status.status.replaceAll("_", " ")}
                    {backboneStatusQuery.data.status.ongoing_outage ? " (outage ongoing)" : ""}
                  </span>
                  {backboneStatusQuery.data.status.last_latency_ms != null ? (
                    <span style={{ color: "#6b7280", fontSize: "12px" }}>
                      {Math.round(backboneStatusQuery.data.status.last_latency_ms)} ms
                    </span>
                  ) : null}
                  <button
                    type="button"
                    disabled={backboneRefreshMutation.isPending}
                    onClick={() => backboneRefreshMutation.mutate()}
                    style={{ ...secondaryButtonStyle, padding: "4px 10px", fontSize: "12px" }}
                  >
                    {backboneRefreshMutation.isPending ? "Refreshing…" : "Refresh backbone status"}
                  </button>
                  {backboneStatusQuery.data.status.auto_regime?.suggest_pin_server_censored ? (
                    <span style={{ fontSize: "12px", color: "#b45309" }}>
                      Frequent re-blocks — consider pinning entry/exit servers to Censored on the Servers page.
                    </span>
                  ) : null}
                </div>
                <div>
                  24h uptime:{" "}
                  {backboneStatusQuery.data.status.uptime_24h_pct != null
                    ? `${backboneStatusQuery.data.status.uptime_24h_pct.toFixed(1)}%`
                    : "—"}{" "}
                  · downtime {Math.round(backboneStatusQuery.data.status.downtime_seconds_24h)}s (
                  {backboneStatusQuery.data.status.outage_count_24h} outages)
                </div>
                {backboneStatusQuery.data.status.timeline_24h?.length ? (
                  <BackboneTimelineBar buckets={backboneStatusQuery.data.status.timeline_24h} />
                ) : null}
                <div>
                  7d uptime:{" "}
                  {backboneStatusQuery.data.status.uptime_7d_pct != null
                    ? `${backboneStatusQuery.data.status.uptime_7d_pct.toFixed(1)}%`
                    : "—"}{" "}
                  · downtime {Math.round(backboneStatusQuery.data.status.downtime_seconds_7d)}s (
                  {backboneStatusQuery.data.status.outage_count_7d} outages)
                </div>
                {(() => {
                  const notable = backboneStatusQuery.data.status.recent_events
                    .filter(
                      (ev) => ev.type === "outage_start" || ev.type === "outage_end" || ev.type === "tier_switch",
                    )
                    .slice(0, 5);
                  if (notable.length === 0) return null;
                  return (
                    <div style={{ marginTop: "4px", fontSize: "12px", color: "#6b7280" }}>
                      <strong>Recent events:</strong>{" "}
                      {notable
                        .map((ev) => {
                          const t = ev.ts.replace("T", " ").replace("Z", " UTC");
                          if (ev.type === "tier_switch") {
                            return `${t} switch ${ev.from_tier ?? "?"}→${ev.to_tier ?? ev.tier ?? "?"}`;
                          }
                          if (ev.type === "outage_end") {
                            return `${t} outage ended (${ev.duration_s != null ? `${Math.round(ev.duration_s)}s` : "?"}${ev.resolved_by ? `, ${ev.resolved_by}` : ""})`;
                          }
                          return `${t} outage started (${ev.tier ?? "?"})`;
                        })
                        .join(" · ")}
                    </div>
                  );
                })()}
                {backboneStatusQuery.data.status.tier_stability?.length ? (
                  <div style={{ marginTop: "6px" }}>
                    <strong>Stability rank:</strong>{" "}
                    {backboneStatusQuery.data.status.dynamic_tier_rank.join(" → ")}
                    <div style={{ marginTop: "4px", fontSize: "12px", color: "#4b5563" }}>
                      {backboneStatusQuery.data.status.tier_stability.map((row) => (
                        <span key={row.tier}>
                          <code>{row.tier}</code> score {row.score.toFixed(2)} · ok {row.probe_ok} / fail{" "}
                          {row.probe_fail}
                          {row.latency_ewma_ms != null
                            ? ` · ${Math.round(row.latency_ewma_ms)}ms`
                            : ""}
                          {" · "}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : backboneStatusQuery.isPending ? (
              <div style={{ marginTop: "10px", fontSize: "12px", color: "#6b7280" }}>Backbone status: loading…</div>
            ) : backboneStatusQuery.isError ? (
              <div
                style={{
                  marginTop: "10px",
                  fontSize: "12px",
                  color: "#b91c1c",
                  display: "flex",
                  gap: "8px",
                  alignItems: "center",
                  flexWrap: "wrap",
                }}
              >
                <span>Backbone status unavailable: {getErrorMessage(backboneStatusQuery.error)}</span>
                <button
                  type="button"
                  onClick={() => void backboneStatusQuery.refetch()}
                  style={{ ...secondaryButtonStyle, padding: "2px 8px", fontSize: "12px" }}
                >
                  Retry
                </button>
              </div>
            ) : null
          ) : null}
          {relayPairId !== null && relay?.applyStatus === "applied" ? (
            <DistributedProfileStatsPanel relayPairId={relayPairId} />
          ) : null}
          <ChainSegmentTunnelPanel chainId={chainId} hopCount={hopCount} />
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          {relayPairId !== null ? (
            <button
              type="button"
              disabled={healthMutation.isPending || applyMutation.isPending || stopMutation.isPending || startMutation.isPending}
              onClick={() => healthMutation.mutate()}
              style={secondaryButtonStyle}
            >
              {healthMutation.isPending ? "Checking..." : "Check health"}
            </button>
          ) : null}
          {relay?.stoppedAt ? (
            <>
              <button
                type="button"
                disabled={startMutation.isPending || applyMutation.isPending || stopMutation.isPending}
                onClick={() => startMutation.mutate()}
                style={primaryButtonStyle}
              >
                {startMutation.isPending ? "Starting..." : "Start chain"}
              </button>
              {relay.stopIncomplete ? (
                <button
                  type="button"
                  disabled={stopMutation.isPending || startMutation.isPending}
                  onClick={() => stopMutation.mutate()}
                  style={secondaryButtonStyle}
                >
                  {stopMutation.isPending ? "Retrying..." : "Retry stop"}
                </button>
              ) : null}
            </>
          ) : relayPairId !== null && relay?.lastApplyAt && relay.applyStatus !== "removed" ? (
            <button
              type="button"
              disabled={stopMutation.isPending || applyMutation.isPending}
              onClick={() => {
                setStopSharedChains([]);
                void (async () => {
                  try {
                    const pairId = await ensureRelayPairId();
                    const preview = await apiFetch<{ sharedChains?: string[] }>(
                      `/api/relay-pairs/${pairId}?previewSharedChains=1&chainId=${chainId}`,
                    ).catch(() => ({ sharedChains: [] }));
                    setStopSharedChains(preview.sharedChains ?? []);
                  } catch {
                    setStopSharedChains([]);
                  }
                  setStopConfirmOpen(true);
                })();
              }}
              style={secondaryButtonStyle}
            >
              {stopMutation.isPending ? "Stopping..." : "Stop chain"}
            </button>
          ) : null}
          <button
            type="button"
            disabled={applyMutation.isPending || Boolean(relay?.stoppedAt) || stopMutation.isPending || startMutation.isPending}
            title={relay?.stoppedAt ? "Start the chain before applying changes." : undefined}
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
        {viewMode && relayPairId != null ? (
          <LegacyConversionPanel
            relayPairId={relayPairId}
            legacyEligible={
              Boolean(relay?.lastApplyAt) &&
              !relay?.allocatedPorts &&
              relay?.applyStatus === "applied" &&
              !relay?.stoppedAt
            }
            conversionStatusEnabled={
              (Boolean(relay?.lastApplyAt) &&
                !relay?.allocatedPorts &&
                relay?.applyStatus === "applied" &&
                !relay?.stoppedAt) ||
              Boolean(relay?.legacyConversionActive)
            }
            onUpdated={onChainUpdated}
          />
        ) : null}
        {relay?.stoppedAt && !applyMutation.isPending ? (
          <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "6px" }}>
            {relay.stopIncomplete
              ? "Stop did not finish on the hosts. Use Retry stop, then Start chain when complete."
              : "Chain is stopped — apply is disabled until you start it again."}
          </div>
        ) : null}
        {stopWarnings.length > 0 ? (
          <div style={{ ...successBoxStyle, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a" }}>
            {stopWarnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        ) : null}
        {stopConfirmOpen ? (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm stop chain"
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(0,0,0,0.45)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 50,
              padding: "24px",
            }}
          >
            <div style={{ background: "#fff", borderRadius: "8px", padding: "20px", maxWidth: "420px", width: "100%" }}>
              <h3 style={{ margin: "0 0 8px", fontSize: "16px" }}>Stop chain?</h3>
              <p style={{ margin: "0 0 12px", fontSize: "14px", color: "#374151" }}>
                This disables owned relay units on entry and exit. Nothing is deleted. Subscribers stay configured but
                will not receive traffic until you start again.
              </p>
              {stopSharedChains.length > 0 ? (
                <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#6b7280" }}>
                  Also affects chains using this relay pair: {stopSharedChains.join(", ")}.
                </p>
              ) : null}
              <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  style={secondaryButtonStyle}
                  disabled={stopMutation.isPending}
                  onClick={() => setStopConfirmOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  style={{ ...primaryButtonStyle, background: "#b91c1c" }}
                  disabled={stopMutation.isPending}
                  onClick={() => stopMutation.mutate()}
                >
                  {stopMutation.isPending ? "Stopping..." : "Stop chain"}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {relay?.lastApplyAt ? (
        <div style={metaTextStyle}>Last applied: {relay.lastApplyAt}</div>
      ) : null}

      {relay?.lastApplyError && !(viewMode && relay.applyStatus === "error") ? (
        <div style={errorBoxStyle}>Last apply error: {relay.lastApplyError}</div>
      ) : null}
      {actionError && actionError !== relay?.lastApplyError ? (
        <div style={errorBoxStyle}>{actionError}</div>
      ) : null}
      {actionMessage ? <div style={successBoxStyle}>{actionMessage}</div> : null}

      <div style={dividerStyle} />

      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "12px", flexWrap: "wrap" }}>
          <div>
            <h3 style={subTitleStyle}>Users with access</h3>
            <p style={helperStyle}>
              Each user has one unified subscription URL combining all protocols from their assigned chains.
            </p>
          </div>
          <Link to="/users" style={advancedLinkStyle}>
            Manage users →
          </Link>
        </div>

        {unassignedUsers.length > 0 ? (
          <div style={addSubFormStyle}>
            <select
              value={selectedExistingUserId}
              onChange={(e) => setSelectedExistingUserId(e.target.value)}
              style={inputStyle}
            >
              <option value="">Grant access to an existing user...</option>
              {unassignedUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!selectedExistingUserId || toggleUserAccessMutation.isPending}
              onClick={handleGrantExistingUser}
              style={secondaryButtonStyle}
            >
              Grant access
            </button>
          </div>
        ) : null}

        <form onSubmit={handleAddUser} style={addSubFormStyle}>
          <input
            type="text"
            placeholder="New user name (e.g. phone, laptop)"
            value={newUserName}
            onChange={(e) => setNewUserName(e.target.value)}
            style={inputStyle}
          />
          <button
            type="submit"
            disabled={addUserMutation.isPending || !newUserName.trim()}
            style={primaryButtonStyle}
          >
            {addUserMutation.isPending ? "Adding..." : "Add user"}
          </button>
        </form>

        {usersQuery.isPending ? (
          <div style={emptySubStyle}>Loading users...</div>
        ) : assignedUsers.length === 0 ? (
          <div style={emptySubStyle}>
            No users have access to this chain yet. Add a user above or assign chains in{" "}
            <Link to="/users">Users</Link>.
          </div>
        ) : (
          <div style={{ display: "grid", gap: "10px", marginTop: "12px" }}>
            {assignedUsers.map((user) => {
              const showUrl = revealedUserId === user.id;
              return (
                <div key={user.id} style={subRowStyle}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontWeight: 600, color: "#111827" }}>{user.name}</span>
                      {!user.enabled ? (
                        <span style={{ ...pillStyle, background: "#f3f4f6", color: "#6b7280", borderColor: "#d1d5db" }}>
                          Disabled
                        </span>
                      ) : null}
                      <span style={{ fontSize: "12px", color: "#6b7280" }}>
                        {user.chainIds.length} {user.chainIds.length === 1 ? "chain" : "chains"}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={() => void handleCopySubscriptionUrl(user)}
                        style={primarySmallButtonStyle}
                      >
                        {copiedUserId === user.id ? "Copied!" : "Copy subscription URL"}
                      </button>
                      <button
                        type="button"
                        disabled={toggleUserAccessMutation.isPending}
                        onClick={() => {
                          if (window.confirm(`Revoke "${user.name}" access to "${chainName}"?`)) {
                            toggleUserAccessMutation.mutate({ user, grant: false });
                          }
                        }}
                        style={dangerSmallButtonStyle}
                      >
                        Revoke access
                      </button>
                    </div>
                  </div>
                  {showUrl ? (
                    <div style={urlBoxStyle}>
                      <code style={{ wordBreak: "break-all", fontSize: "12px", color: "#111827" }}>
                        {resolvePublicSubscriptionUrl(user)}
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
          onClick={() => setTlsExpanded((v) => !v)}
          style={collapseToggleStyle}
        >
          <span>{tlsExpanded ? "▾" : "▸"} Verified TLS &amp; Relay Profiles (fast-ru / ports)</span>
          <span style={{ fontSize: "12px", color: tlsVerified ? "#065f46" : "#6b7280", fontWeight: 500 }}>
            {relay?.sidecarTls?.verified ? `Verified (${relay.sidecarTls.domain})` : "Self-signed · Default ports"}
          </span>
        </button>

        {tlsExpanded ? (
          <div style={cdnBodyStyle}>
            <div style={cdnFieldsGridStyle}>
              <label style={fieldLabelStyle}>
                Profile name prefix
                <input
                  type="text"
                  placeholder="De-frankfurt"
                  value={profilePrefix}
                  onChange={(e) => setProfilePrefix(e.target.value)}
                  style={inputStyle}
                />
              </label>
              <label style={fieldLabelStyle}>
                XHTTP REALITY entry port
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={xrealityPort}
                  onChange={(e) => setXrealityPort(e.target.value)}
                  style={inputStyle}
                />
              </label>
            </div>

            <label style={fieldLabelStyle}>
              Backbone network mode
              <select
                style={inputStyle}
                value={backboneNetworkMode}
                onChange={(e) =>
                  setBackboneNetworkMode(e.target.value as "inherit" | "auto" | "free" | "censored")
                }
              >
                <option value="inherit">Inherit from servers</option>
                <option value="auto">Auto</option>
                <option value="free">Free internet</option>
                <option value="censored">Censored</option>
              </select>
              {relay?.effectiveBackboneMode ? (
                <span style={{ fontSize: "12px", color: "#6b7280" }}>
                  Effective: <strong>{relay.effectiveBackboneMode}</strong>
                </span>
              ) : null}
            </label>

            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "14px", fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={shareBackbone}
                onChange={(e) => setShareBackbone(e.target.checked)}
              />
              Share backbone with other chains on the same Entry → Exit hop
            </label>

            <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "14px", fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={sni443Enabled}
                onChange={(e) => setSni443Enabled(e.target.checked)}
                style={{ marginTop: "3px" }}
              />
              <span>
                Доступен на порту 443 (SNI)
                {relay?.sni443?.allocated && Object.keys(relay.sni443.allocated).length > 0 ? (
                  <span style={{ display: "block", fontSize: "12px", color: "#6b7280", fontWeight: 400, marginTop: "4px" }}>
                    {Object.entries(relay.sni443.allocated)
                      .map(([purpose, sni]) => `${purpose}: ${sni}`)
                      .join(" · ")}
                  </span>
                ) : null}
                {sni443Enabled ? (
                  <span style={{ display: "block", fontSize: "12px", color: "#b45309", fontWeight: 400, marginTop: "4px" }}>
                    Первое включение переносит существующие сайты на :443 за stream-фронт (короткий reload nginx).
                  </span>
                ) : null}
              </span>
            </label>
            {relay?.pairNamespace ? (
              <div style={{ fontSize: "12px", color: "#4b5563", lineHeight: 1.5 }}>
                <div>
                  Namespace: <code>{relay.pairNamespace}</code>
                  {relay.allocatedPorts ? (
                    <>
                      {" "}
                      · entry/client ports:{" "}
                      {Object.entries(relay.allocatedPorts.entry)
                        .filter(([k]) => !k.startsWith("bb_") && !k.startsWith("stats_"))
                        .slice(0, 6)
                        .map(([k, p]) => `${k}=${p}`)
                        .join(", ")}
                      {Object.keys(relay.allocatedPorts.entry).length > 6 ? "…" : ""}
                    </>
                  ) : (
                    " · ports allocated on next Apply"
                  )}
                </div>
              </div>
            ) : null}

            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "14px", fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={tlsVerified}
                onChange={(e) => setTlsVerified(e.target.checked)}
              />
              Use verified CA-signed TLS (removes Not secure warning for Hysteria2 / TUIC)
            </label>

            <p style={{ margin: 0, fontSize: "13px", color: "#6b7280" }}>
              Uses a real Let&apos;s Encrypt certificate for your domain instead of a self-signed one.
            </p>

            {tlsVerified ? (
              <>
                <div style={cdnFieldsGridStyle}>
                  <label style={fieldLabelStyle}>
                    TLS domain (SNI)
                    <input
                      type="text"
                      placeholder="vpn.example.com"
                      value={tlsDomain}
                      onChange={(e) => handleTlsDomainChange(e.target.value)}
                      style={inputStyle}
                    />
                    <span style={{ fontSize: "12px", color: "#6b7280", fontWeight: 400 }}>
                      {tlsCustomPaths
                        ? "Using custom certificate paths (see Advanced)."
                        : "Standard Let's Encrypt / relay certificate paths are auto-filled from this domain."}
                    </span>
                  </label>
                </div>
                <button
                  type="button"
                  data-testid="tls-advanced-toggle"
                  onClick={() => setTlsAdvancedOpen((v) => !v)}
                  style={collapseToggleStyle}
                >
                  <span>{tlsAdvancedOpen ? "▾" : "▸"} Advanced: custom certificate paths</span>
                  {tlsCustomPaths ? (
                    <span style={{ fontSize: "12px", color: "#92400e", fontWeight: 500 }}>Custom paths</span>
                  ) : null}
                </button>
                {tlsAdvancedOpen ? (
                  <div data-testid="tls-advanced-paths" style={{ display: "grid", gap: "10px" }}>
                    <div style={cdnFieldsGridStyle}>
                      {(
                        [
                          ["Exit cert path", tlsCertPath, setTlsCertPath, "/etc/vpn-relay/certs/vpn.example.com/fullchain.pem"],
                          ["Exit key path", tlsKeyPath, setTlsKeyPath, "/etc/vpn-relay/certs/vpn.example.com/privkey.pem"],
                          ["Entry cert path", tlsEntryCertPath, setTlsEntryCertPath, "/etc/letsencrypt/live/vpn.example.com/fullchain.pem"],
                          ["Entry key path", tlsEntryKeyPath, setTlsEntryKeyPath, "/etc/letsencrypt/live/vpn.example.com/privkey.pem"],
                        ] as const
                      ).map(([label, value, setter, placeholder]) => (
                        <label key={label} style={fieldLabelStyle}>
                          {label}
                          <input
                            type="text"
                            aria-label={label}
                            placeholder={placeholder}
                            value={value}
                            onChange={(e) => editTlsPath(setter, e.target.value)}
                            style={inputStyle}
                          />
                        </label>
                      ))}
                    </div>
                    {tlsCustomPaths ? (
                      <div>
                        <button type="button" onClick={resetTlsPaths} style={collapseToggleStyle}>
                          Reset to auto paths
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                disabled={saveTlsProfilesMutation.isPending}
                onClick={() => saveTlsProfilesMutation.mutate()}
                style={secondaryButtonStyle}
              >
                {saveTlsProfilesMutation.isPending ? "Saving..." : "Save TLS & profile settings"}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div>
        <button
          type="button"
          onClick={() => setCdnExpanded((v) => !v)}
          style={collapseToggleStyle}
        >
          <span>{cdnExpanded ? "▾" : "▸"} Whitelist / CDN bypass</span>
          <span style={{ fontSize: "12px", color: cdnEnabled ? "#065f46" : "#6b7280", fontWeight: 500 }}>
            {relay?.cdnFallbackEnabled ? `Enabled (${relay.cdnDeliveryDomain})` : "Optional · Off"}
          </span>
        </button>

        {cdnExpanded ? (
          <div style={cdnBodyStyle}>
            <label style={fieldLabelStyle}>
              CDN bypass endpoint
              <span style={{ fontSize: "12px", color: "#6b7280", fontWeight: 400 }}>
                Pick a dedicated endpoint from Settings → CDN bypasses, or use embedded per-chain settings below.
              </span>
              <select
                value={cdnEndpointId === "" ? "" : String(cdnEndpointId)}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "") {
                    setCdnEndpointId("");
                  } else {
                    setCdnEndpointId(Number(v));
                    setCdnEnabled(true);
                  }
                }}
                style={inputStyle}
                data-testid="chain-cdn-endpoint-select"
              >
                <option value="">None (embedded / legacy)</option>
                {(cdnEndpointsQuery.data ?? []).map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    {ep.label} — {ep.deliveryDomain}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "14px", fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={cdnEnabled}
                disabled={cdnEndpointId !== ""}
                onChange={(e) => setCdnEnabled(e.target.checked)}
              />
              Enable CDN bypass fallback in subscriptions
            </label>

            {cdnEnabled && cdnEndpointId === "" ? (
              <CdnBypassChainEditor
                entryProfileId={entryProfileId}
                exitProfileId={exitProfileId}
                exitLabel={exitLabel}
                originHost={exitHost}
                provider={cdnProvider}
                onProviderChange={setCdnProvider}
                deliveryDomain={cdnDomain}
                onDeliveryDomainChange={setCdnDomain}
                xhttpPath={cdnPath}
                onXhttpPathChange={setCdnPath}
                relayPairId={relayPairId}
                showEdgeTokenReveal={Boolean(relay?.cdnFallbackEnabled)}
                onAttachCdnEndpoint={(id) => {
                  setCdnEndpointId(id);
                  setCdnEnabled(true);
                }}
              />
            ) : !cdnEnabled ? (
              <p style={{ margin: 0, fontSize: "13px", color: "#6b7280" }}>
                Off. Enable to add a whitelist bypass profile (VLESS XHTTP via CDN) to subscriptions.
              </p>
            ) : null}

            {cdnEnabled && cdnEndpointId !== "" ? (
              <p style={{ margin: 0, fontSize: "13px", color: "#065f46" }}>
                Using dedicated CDN endpoint #{cdnEndpointId}. Configure and test it under Settings → CDN bypasses,
                then Apply this chain.
              </p>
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
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  overflowWrap: "anywhere",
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
