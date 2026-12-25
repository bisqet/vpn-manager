import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, type CSSProperties } from "react";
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

function healthPct(a: { pct24h: number | null; effectivePct24h: number | null }): number | null {
  return a.effectivePct24h ?? a.pct24h;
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

function summarizeProfiles(profiles: DistributedProfileMetrics[]): {
  count: number;
  effectivePct: number | null;
  requests24h: number;
  failures24h: number;
} {
  let requests24h = 0;
  let failures24h = 0;
  const effectiveValues: number[] = [];
  for (const p of profiles) {
    requests24h += p.onChain.requests24h;
    failures24h += p.onChain.failures24h;
    const e = healthPct(p.availability);
    if (e != null) effectiveValues.push(e);
  }
  const effectivePct =
    effectiveValues.length > 0
      ? Math.round((effectiveValues.reduce((a, b) => a + b, 0) / effectiveValues.length) * 10) / 10
      : null;
  return { count: profiles.length, effectivePct, requests24h, failures24h };
}

export function DistributedProfileStatsPanel({ relayPairId }: { relayPairId: number }) {
  const query = useQuery({
    queryKey: ["distributed-profiles", relayPairId],
    queryFn: () => fetchRelayDistributedProfiles(relayPairId),
    staleTime: 45_000,
  });

  const summary = useMemo(
    () => summarizeProfiles(query.data?.profiles ?? []),
    [query.data?.profiles],
  );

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

  return (
    <details style={{ marginTop: "14px" }} data-testid="distributed-profile-stats">
      <summary style={{ cursor: "pointer", fontSize: "13px", fontWeight: 600 }}>
        Distributed subscription profiles ({summary.count}) — effective {pctLabel(summary.effectivePct)} ·{" "}
        {summary.requests24h} routed / {summary.failures24h} on-chain fail (24h)
      </summary>
      <PanelBody>
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px" }}>
          <button type="button" style={{ fontSize: "12px" }} onClick={() => void query.refetch()}>
            Refresh
          </button>
        </div>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#6b7280" }}>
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
      </PanelBody>
    </details>
  );
}

function PanelBody({ children }: { children: React.ReactNode }) {
  return <div style={{ paddingTop: "4px" }}>{children}</div>;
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

  if (hopCount < 2) return null;

  if (query.isPending) {
    return <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "12px" }}>Inter-hop tunnel stats: loading…</div>;
  }

  if (query.isError) {
    const msg = query.error instanceof ApiError ? query.error.message : "Failed to load segment stats";
    return (
      <div style={{ fontSize: "12px", color: "#b91c1c", marginTop: "12px" }}>
        Inter-hop tunnel stats unavailable: {msg}
      </div>
    );
  }

  const segments = query.data?.segments ?? [];
  const rollup = query.data?.rollup ?? { pct24h: null, segmentCount: 0, unhealthySegments: 0 };
  if (segments.length === 0) return null;

  return (
    <div style={{ marginTop: "16px", padding: "12px", border: "1px solid #e5e7eb", borderRadius: "8px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
        <strong style={{ fontSize: "13px" }}>Chain segment tunnel health</strong>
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
        TCP reachability plus on-chain forwarding failures per segment ({rollup.segmentCount} segment
        {rollup.segmentCount === 1 ? "" : "s"}). Rollup 24h: {pctLabel(rollup.pct24h)}
        {rollup.unhealthySegments > 0 ? ` · ${rollup.unhealthySegments} degraded` : ""}.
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
    </div>
  );
}