import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import {
  fetchChainSegmentTunnels,
  fetchRelayDistributedProfiles,
  formatTrafficPair,
  refreshChainSegmentTunnels,
  type ChainSegmentTunnelMetrics,
  type DistributedProfileMetrics,
} from "../api/observability";
import { ApiError } from "../api/client";
import { BackboneTimelineBar } from "./ChainRelayPanel";

function pctLabel(p: number | null): string {
  return p == null ? "—" : `${p.toFixed(1)}%`;
}

const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "13px",
  marginTop: "8px",
};

const thStyle: CSSProperties = {
  textAlign: "left",
  borderBottom: "1px solid #e5e7eb",
  padding: "6px 8px",
  color: "#6b7280",
  fontWeight: 600,
};

const tdStyle: CSSProperties = {
  padding: "6px 8px",
  borderBottom: "1px solid #f3f4f6",
  verticalAlign: "top",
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

const AVAILABILITY_HEALTHY_PCT = 95;

export function isDistributedProfileDegraded(a: DistributedProfileMetrics["availability"]): boolean {
  return a.pct24h != null && a.pct24h < AVAILABILITY_HEALTHY_PCT;
}

export function distributedProfileStatsHeaderSummary(profiles: DistributedProfileMetrics[]): string {
  const upload24h = profiles.reduce((sum, p) => sum + p.traffic.upload24h, 0);
  const download24h = profiles.reduce((sum, p) => sum + p.traffic.download24h, 0);
  const countLabel = `${profiles.length} profile${profiles.length === 1 ? "" : "s"}`;
  return `${countLabel} · ${formatTrafficPair(upload24h, download24h)} (24h)`;
}

export function distributedProfileWorstUptime24h(profiles: DistributedProfileMetrics[]): number | null {
  let worst: number | null = null;
  for (const p of profiles) {
    if (p.availability.pct24h == null) continue;
    worst = worst == null ? p.availability.pct24h : Math.min(worst, p.availability.pct24h);
  }
  return worst;
}

function availabilityBlock(a: DistributedProfileMetrics["availability"]): React.ReactNode {
  const unhealthy = isDistributedProfileDegraded(a);
  return (
    <div>
      <div style={{ color: unhealthy ? "#b91c1c" : "#065f46" }}>{pctLabel(a.pct24h)} uptime (24h)</div>
      <div style={{ fontSize: "12px", color: "#6b7280" }}>
        probes ok {a.probeOk24h} / fail {a.probeFail24h}
      </div>
      {a.lastError ? (
        <div style={{ fontSize: "11px", color: "#b91c1c", marginTop: "2px" }} title={a.lastErrorAt ?? undefined}>
          {a.lastError}
        </div>
      ) : null}
    </div>
  );
}

export function DistributedProfileStatsPanel({
  relayPairId,
  chainId,
  hopCount = 0,
}: {
  relayPairId: number;
  chainId?: number;
  hopCount?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: ["distributed-profiles", relayPairId],
    queryFn: () => fetchRelayDistributedProfiles(relayPairId),
    staleTime: 45_000,
  });

  if (query.isPending) {
    return <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "10px" }}>Subscription profile stats: loading…</div>;
  }
  if (query.isError) {
    const msg = query.error instanceof ApiError ? query.error.message : "Failed to load profile stats";
    return (
      <div style={{ fontSize: "12px", color: "#b91c1c", marginTop: "10px" }}>
        Subscription profile stats unavailable: {msg}
      </div>
    );
  }

  const profiles = query.data?.profiles ?? [];
  if (profiles.length === 0) {
    return null;
  }

  const degradedCount = profiles.filter((p) => isDistributedProfileDegraded(p.availability)).length;
  const worstUptime = distributedProfileWorstUptime24h(profiles);

  return (
    <div style={{ marginTop: "14px" }} data-testid="distributed-profile-stats-panel">
      <div style={{ display: "flex", gap: "8px", alignItems: "stretch" }}>
        <button
          type="button"
          data-testid="distributed-profile-stats-toggle"
          onClick={() => setExpanded((v) => !v)}
          style={{ ...collapseToggleStyle, flex: 1 }}
        >
          <span>
            {expanded ? "▾" : "▸"} Profiles health
          </span>
          <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }}>
            <span style={{ fontSize: "12px", color: "#6b7280", fontWeight: 500 }}>
              {distributedProfileStatsHeaderSummary(profiles)}
            </span>
            {degradedCount > 0 && worstUptime != null ? (
              <span style={{ fontSize: "12px", color: "#b91c1c", fontWeight: 600 }}>
                {worstUptime.toFixed(1)}% worst uptime (24h)
              </span>
            ) : null}
          </span>
        </button>
        <button
          type="button"
          data-testid="distributed-profile-stats-refresh"
          style={{
            fontSize: "12px",
            padding: "0 12px",
            borderRadius: "10px",
            border: "1px solid #e5e7eb",
            background: "#ffffff",
            cursor: "pointer",
            flexShrink: 0,
          }}
          onClick={() => void query.refetch()}
        >
          Refresh
        </button>
      </div>
      {expanded ? (
        <div data-testid="distributed-profile-stats-body" style={{ marginTop: "10px" }}>
          <p style={{ margin: "0 0 4px", fontSize: "12px", color: "#6b7280" }}>
            Per-protocol traffic (24h / 7d / all-time) and availability from relay sidecar stats probes.
          </p>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Profile</th>
                <th style={thStyle}>Traffic (24h)</th>
                <th style={thStyle}>Traffic (7d)</th>
                <th style={thStyle}>All-time</th>
                <th style={thStyle}>Availability</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.profileKind}>
                  <td style={tdStyle}>{p.label}</td>
                  <td style={tdStyle}>{formatTrafficPair(p.traffic.upload24h, p.traffic.download24h)}</td>
                  <td style={tdStyle}>{formatTrafficPair(p.traffic.upload7d, p.traffic.download7d)}</td>
                  <td style={tdStyle}>{formatTrafficPair(p.traffic.uploadAllTime, p.traffic.downloadAllTime)}</td>
                  <td style={tdStyle}>{availabilityBlock(p.availability)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {chainId != null && hopCount >= 2 ? (
            <div data-testid="chain-segment-health-in-profiles" style={{ marginTop: "16px" }}>
              <ChainSegmentTunnelPanel chainId={chainId} hopCount={hopCount} embedded />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function segmentRow(seg: ChainSegmentTunnelMetrics): React.ReactNode {
  const label = `${seg.fromLabel} (hop ${seg.fromHopPosition}) → ${seg.toLabel} (hop ${seg.toHopPosition})`;
  return (
    <tr key={seg.segmentIndex}>
      <td style={tdStyle}>{label}</td>
      <td style={tdStyle}>
        TCP reachability to next hop :{seg.probePort}
        {seg.availability.lastLatencyMs != null ? ` · ${seg.availability.lastLatencyMs} ms` : ""}
      </td>
      <td style={tdStyle}>{availabilityBlock(seg.availability)}</td>
    </tr>
  );
}

export function ChainSegmentTunnelPanel({
  chainId,
  hopCount,
  embedded = false,
}: {
  chainId: number;
  hopCount: number;
  /** When true, omit outer card chrome (used inside Profiles health). */
  embedded?: boolean;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["chain-segment-tunnels", chainId],
    queryFn: () => fetchChainSegmentTunnels(chainId),
    enabled: hopCount >= 2,
    staleTime: 60_000,
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshChainSegmentTunnels(chainId),
    onSuccess: (data) => {
      queryClient.setQueryData(["chain-segment-tunnels", chainId], data);
    },
  });

  if (hopCount < 2) return null;

  if (query.isPending) {
    const pending = (
      <div style={{ fontSize: "12px", color: "#6b7280", marginTop: embedded ? "4px" : "12px" }}>
        Chain segment health: loading…
      </div>
    );
    return embedded ? pending : pending;
  }

  if (query.isError) {
    const msg = query.error instanceof ApiError ? query.error.message : "Failed to load segment stats";
    const err = (
      <div style={{ fontSize: "12px", color: "#b91c1c", marginTop: embedded ? "4px" : "12px" }}>
        Chain segment health unavailable: {msg}
      </div>
    );
    return err;
  }

  const segments = query.data?.segments ?? [];
  const rollup = query.data?.rollup ?? { pct24h: null, segmentCount: 0, unhealthySegments: 0 };
  if (segments.length === 0) return null;

  const inner = (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
        <strong style={{ fontSize: "13px" }}>Chain segment health</strong>
        <button
          type="button"
          style={{ fontSize: "12px" }}
          disabled={refreshMutation.isPending}
          onClick={() => refreshMutation.mutate()}
        >
          {refreshMutation.isPending ? "Probing…" : "Refresh segments"}
        </button>
      </div>
      <p style={{ margin: "4px 0 8px", fontSize: "12px", color: "#6b7280" }}>
        Independent liveness between each adjacent hop pair ({rollup.segmentCount} segment
        {rollup.segmentCount === 1 ? "" : "s"}). Chain rollup 24h: {pctLabel(rollup.pct24h)}
        {rollup.unhealthySegments > 0 ? ` · ${rollup.unhealthySegments} degraded` : ""}.
      </p>
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={thStyle}>Segment</th>
            <th style={thStyle}>Probe</th>
            <th style={thStyle}>Availability</th>
          </tr>
        </thead>
        <tbody>{segments.map((seg) => segmentRow(seg))}</tbody>
      </table>
      {segments[0]?.availability.timeline24h?.length ? (
        <div style={{ marginTop: "8px" }}>
          <BackboneTimelineBar buckets={segments[0]!.availability.timeline24h} />
          <div style={{ fontSize: "11px", color: "#9ca3af" }}>Timeline shown for first segment.</div>
        </div>
      ) : null}
    </>
  );

  if (embedded) {
    return <div data-testid="chain-segment-tunnel-panel-embedded">{inner}</div>;
  }

  return (
    <div style={{ marginTop: "16px", padding: "12px", border: "1px solid #e5e7eb", borderRadius: "8px" }}>
      {inner}
    </div>
  );
}