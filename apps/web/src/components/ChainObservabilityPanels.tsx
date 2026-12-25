import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  fetchChainSegmentTunnels,
  fetchRelayDistributedProfiles,
  formatTrafficPair,
  refreshChainSegmentTunnels,
  type ChainSegmentTunnelMetrics,
  type DistributedProfileMetrics,
  type OnChainMetrics,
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

const headerRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "8px",
  flexWrap: "wrap",
};

const toggleButtonStyle: CSSProperties = {
  cursor: "pointer",
  fontSize: "13px",
  fontWeight: 600,
  background: "none",
  border: "none",
  padding: 0,
  textAlign: "left",
  color: "inherit",
};

function healthPct(a: { pct24h: number | null; effectivePct24h: number | null }): number | null {
  return a.effectivePct24h ?? a.pct24h;
}

export function distributedProfileWorstUptime24h(profiles: DistributedProfileMetrics[]): number | null {
  const values = profiles
    .map((p) => healthPct(p.availability))
    .filter((v): v is number => v != null);
  if (values.length === 0) return null;
  return Math.min(...values);
}

export function distributedProfileStatsHeaderSummary(profiles: DistributedProfileMetrics[]): string {
  let upload24h = 0;
  let download24h = 0;
  for (const p of profiles) {
    upload24h += p.traffic.upload24h;
    download24h += p.traffic.download24h;
  }
  const worst = distributedProfileWorstUptime24h(profiles);
  const traffic = formatTrafficPair(upload24h, download24h);
  const worstPart = worst != null ? `${worst.toFixed(1)}% worst uptime` : "— worst uptime";
  return `${profiles.length} profiles · 24h ${traffic} · ${worstPart}`;
}

export function chainSegmentHealthHeaderSummary(
  segments: ChainSegmentTunnelMetrics[],
  rollup: { pct24h: number | null; segmentCount: number; unhealthySegments: number },
): string {
  let requests24h = 0;
  let failures24h = 0;
  for (const s of segments) {
    requests24h += s.onChain.requests24h;
    failures24h += s.onChain.failures24h;
  }
  const degraded =
    rollup.unhealthySegments > 0 ? ` · ${rollup.unhealthySegments} degraded` : "";
  return `${rollup.segmentCount} segment${rollup.segmentCount === 1 ? "" : "s"} · rollup ${pctLabel(rollup.pct24h)} · ${requests24h} routed / ${failures24h} on-chain fail (24h)${degraded}`;
}

function CollapsibleHealthPanel(props: {
  testIdPrefix: string;
  title: string;
  headerSummary: string;
  refreshLabel: string;
  refreshPending?: boolean;
  onRefresh: () => void;
  children: ReactNode;
}): React.ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: "14px" }} data-testid={`${props.testIdPrefix}-section`}>
      <div style={headerRowStyle}>
        <button
          type="button"
          style={toggleButtonStyle}
          data-testid={`${props.testIdPrefix}-toggle`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "▾" : "▸"} {props.title} — {props.headerSummary}
        </button>
        <button
          type="button"
          style={{ fontSize: "12px" }}
          data-testid={`${props.testIdPrefix}-refresh`}
          disabled={props.refreshPending}
          onClick={(e) => {
            e.stopPropagation();
            props.onRefresh();
          }}
        >
          {props.refreshPending ? "Refreshing…" : props.refreshLabel}
        </button>
      </div>
      {open ? (
        <div data-testid={`${props.testIdPrefix}-body`} style={{ paddingTop: "8px" }}>
          {props.children}
        </div>
      ) : null}
    </div>
  );
}

function availabilityBlock(a: DistributedProfileMetrics["availability"]): React.ReactNode {
  const effective = healthPct(a);
  const unhealthy = effective != null && effective < 95;
  return (
    <div>
      <div style={{ color: unhealthy ? "#b91c1c" : "#065f46" }}>
        {pctLabel(effective)} effective (24h)
      </div>
      <div style={{ fontSize: "12px", color: "#6b7280" }}>
        sidecar probe {pctLabel(a.pct24h)} · probes ok {a.probeOk24h} / fail {a.probeFail24h}
      </div>
      {a.lastError ? (
        <div style={{ fontSize: "11px", color: "#b91c1c", marginTop: "2px" }} title={a.lastErrorAt ?? undefined}>
          {a.lastError}
        </div>
      ) : null}
    </div>
  );
}

function onChainBlock(o: OnChainMetrics): React.ReactNode {
  if (o.requests24h <= 0 && o.requestsAllTime <= 0) {
    return <span style={{ fontSize: "12px", color: "#9ca3af" }}>No routed requests sampled yet</span>;
  }
  const bad = o.failureRatePct24h != null && o.failureRatePct24h >= 5;
  const topErrors = Object.entries(o.errorBreakdown24h)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  return (
    <div>
      <div style={{ color: bad ? "#b91c1c" : "#374151" }}>
        {o.requests24h} routed · {o.failures24h} on-chain fail ({pctLabel(o.failureRatePct24h)})
      </div>
      <div style={{ fontSize: "11px", color: "#6b7280" }}>
        7d: {o.requests7d} req / {o.failures7d} fail
      </div>
      {topErrors.length > 0 ? (
        <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "2px" }}>
          {topErrors.map(([k, v]) => `${k}: ${v}`).join(" · ")}
        </div>
      ) : null}
    </div>
  );
}

export function DistributedProfileStatsPanel({ relayPairId }: { relayPairId: number }) {
  const query = useQuery({
    queryKey: ["distributed-profiles", relayPairId],
    queryFn: () => fetchRelayDistributedProfiles(relayPairId),
    staleTime: 45_000,
  });

  const profiles = query.data?.profiles ?? [];
  const headerSummary = useMemo(
    () => distributedProfileStatsHeaderSummary(profiles),
    [profiles],
  );

  if (query.isPending) {
    return <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "10px" }}>Profiles health: loading…</div>;
  }
  if (query.isError) {
    const msg = query.error instanceof ApiError ? query.error.message : "Failed to load profile stats";
    return (
      <div style={{ fontSize: "12px", color: "#b91c1c", marginTop: "10px" }}>
        Profiles health unavailable: {msg}
      </div>
    );
  }

  if (profiles.length === 0) {
    return null;
  }

  return (
    <CollapsibleHealthPanel
      testIdPrefix="distributed-profile-stats"
      title="Profiles health"
      headerSummary={headerSummary}
      refreshLabel="Refresh"
      onRefresh={() => void query.refetch()}
    >
      <p style={{ margin: "0 0 4px", fontSize: "12px", color: "#6b7280" }}>
        Per-protocol traffic and on-chain request outcomes from relay journals (authenticated traffic only).
      </p>
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={thStyle}>Profile</th>
            <th style={thStyle}>Traffic (24h)</th>
            <th style={thStyle}>On-chain (24h)</th>
            <th style={thStyle}>Health</th>
          </tr>
        </thead>
        <tbody>
          {profiles.map((p) => (
            <tr key={p.profileKind}>
              <td style={tdStyle}>{p.label}</td>
              <td style={tdStyle}>{formatTrafficPair(p.traffic.upload24h, p.traffic.download24h)}</td>
              <td style={tdStyle}>{onChainBlock(p.onChain)}</td>
              <td style={tdStyle}>{availabilityBlock(p.availability)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </CollapsibleHealthPanel>
  );
}

function segmentRow(seg: ChainSegmentTunnelMetrics): React.ReactNode {
  const label = `${seg.fromLabel} (hop ${seg.fromHopPosition}) → ${seg.toLabel} (hop ${seg.toHopPosition})`;
  const effective = healthPct(seg.availability);
  return (
    <tr key={seg.segmentIndex}>
      <td style={tdStyle}>{label}</td>
      <td style={tdStyle}>
        TCP :{seg.probePort}
        {seg.availability.lastLatencyMs != null ? ` · ${seg.availability.lastLatencyMs} ms` : ""}
        <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "4px" }}>{onChainBlock(seg.onChain)}</div>
      </td>
      <td style={tdStyle}>
        {availabilityBlock(seg.availability)}
        <div style={{ fontSize: "11px", color: "#6b7280" }}>effective {pctLabel(effective)}</div>
      </td>
    </tr>
  );
}

export function ChainSegmentTunnelPanel({ chainId, hopCount }: { chainId: number; hopCount: number }) {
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

  const segments = query.data?.segments ?? [];
  const rollup = query.data?.rollup ?? { pct24h: null, segmentCount: 0, unhealthySegments: 0 };
  const headerSummary = useMemo(
    () => chainSegmentHealthHeaderSummary(segments, rollup),
    [segments, rollup],
  );

  if (hopCount < 2) return null;

  if (query.isPending) {
    return <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "12px" }}>Chain segment health: loading…</div>;
  }

  if (query.isError) {
    const msg = query.error instanceof ApiError ? query.error.message : "Failed to load segment stats";
    return (
      <div style={{ fontSize: "12px", color: "#b91c1c", marginTop: "12px" }}>
        Chain segment health unavailable: {msg}
      </div>
    );
  }

  if (segments.length === 0) return null;

  return (
    <CollapsibleHealthPanel
      testIdPrefix="chain-segment-health"
      title="Chain segment health"
      headerSummary={headerSummary}
      refreshLabel="Refresh segments"
      refreshPending={refreshMutation.isPending}
      onRefresh={() => refreshMutation.mutate()}
    >
      <p style={{ margin: "0 0 8px", fontSize: "12px", color: "#6b7280" }}>
        TCP reachability plus on-chain forwarding failures per adjacent hop pair.
      </p>
      <table style={tableStyle}>
        <thead>
          <tr>
            <th style={thStyle}>Segment</th>
            <th style={thStyle}>Probe &amp; on-chain</th>
            <th style={thStyle}>Health</th>
          </tr>
        </thead>
        <tbody>{segments.map((seg) => segmentRow(seg))}</tbody>
      </table>
      {segments[0]?.availability.timeline24h?.length ? (
        <div style={{ marginTop: "8px" }}>
          <BackboneTimelineBar buckets={segments[0]!.availability.timeline24h} />
          <div style={{ fontSize: "11px", color: "#9ca3af" }}>Timeline shown for first segment (TCP probes).</div>
        </div>
      ) : null}
    </CollapsibleHealthPanel>
  );
}