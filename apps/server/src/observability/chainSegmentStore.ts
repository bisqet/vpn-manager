import type { Database } from "bun:sqlite";
import {
  computeAvailabilityPercent,
  computeProbeTimeline24h,
  countProbeOutcomes,
  parseProbeSampleRingJson,
  pushProbeSample,
  recentErrorEvents,
  type ProbeOutcomeSample,
} from "./probeSampleRing";
import type { ChainTunnelSegment } from "./chainSegmentList";
import { buildOnChainMetricsDto, type OnChainMetricsDto } from "./onChainRecord";

export type ChainSegmentMetricsDto = {
  chainId: number;
  segmentIndex: number;
  fromHopPosition: number;
  toHopPosition: number;
  fromProfileId: number;
  toProfileId: number;
  fromLabel: string;
  toLabel: string;
  probePort: number;
  availability: {
    pct24h: number | null;
    pct7d: number | null;
    probeOk24h: number;
    probeFail24h: number;
    lastProbeAt: string | null;
    lastLatencyMs: number | null;
    lastError: string | null;
    lastErrorAt: string | null;
    recentErrors: Array<{ at: string; error: string }>;
    timeline24h: ReturnType<typeof computeProbeTimeline24h>;
    effectivePct24h: number | null;
  };
  onChain: OnChainMetricsDto;
};

type SegmentRow = {
  chain_id: number;
  segment_index: number;
  from_hop_position: number;
  to_hop_position: number;
  from_profile_id: number;
  to_profile_id: number;
  probe_port: number;
  probe_samples_json: string;
  last_probe_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_error_at: string | null;
  hourly_on_chain_json: string;
  on_chain_error_json: string;
  on_chain_requests_total: number;
  on_chain_failures_total: number;
};

export function recordChainSegmentProbe(opts: {
  db: Database;
  segment: ChainTunnelSegment;
  probedAt: string;
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
}): void {
  const { db, segment, probedAt, ok, latencyMs, error } = opts;
  const existing = db
    .query<{ probe_samples_json: string }, [number, number]>(
      `SELECT probe_samples_json FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?`,
    )
    .get(segment.chainId, segment.segmentIndex);

  let ring = parseProbeSampleRingJson(existing?.probe_samples_json);
  const sample: ProbeOutcomeSample = { at: probedAt, ok, latencyMs, error };
  ring = pushProbeSample(ring, sample);

  db.query(
    `UPDATE chain_segment_tunnel_metrics
     SET probe_samples_json = ?, last_probe_at = ?, last_latency_ms = ?,
         last_error = ?, last_error_at = ?, updated_at = datetime('now')
     WHERE chain_id = ? AND segment_index = ?`,
  ).run(
    JSON.stringify(ring),
    probedAt,
    latencyMs,
    ok ? null : error,
    ok ? null : probedAt,
    segment.chainId,
    segment.segmentIndex,
  );
}

export function listChainSegmentMetricsForChain(
  db: Database,
  chainId: number,
  segments: ChainTunnelSegment[],
  nowMs: number,
): ChainSegmentMetricsDto[] {
  const rows = db
    .query<SegmentRow, [number]>(
      `SELECT chain_id, segment_index, from_hop_position, to_hop_position, from_profile_id, to_profile_id,
              probe_port, probe_samples_json, last_probe_at, last_latency_ms, last_error, last_error_at,
              hourly_on_chain_json, on_chain_error_json, on_chain_requests_total, on_chain_failures_total
       FROM chain_segment_tunnel_metrics
       WHERE chain_id = ? ORDER BY segment_index ASC`,
    )
    .all(chainId);

  const byIndex = new Map(rows.map((r) => [r.segment_index, r]));
  const chainSegments = segments.filter((s) => s.chainId === chainId);

  return chainSegments.map((seg) => {
    const row = byIndex.get(seg.segmentIndex);
    const probes = parseProbeSampleRingJson(row?.probe_samples_json);
    const counts24 = countProbeOutcomes(probes, nowMs, 24 * 3_600_000);
    const probePct24h = computeAvailabilityPercent(probes, nowMs, 24 * 3_600_000);
    const onChain = buildOnChainMetricsDto({
      hourlyJson: row?.hourly_on_chain_json,
      errorJson: row?.on_chain_error_json,
      requestsTotal: row?.on_chain_requests_total ?? 0,
      failuresTotal: row?.on_chain_failures_total ?? 0,
      probePct24h,
      nowMs,
    });
    return {
      chainId: seg.chainId,
      segmentIndex: seg.segmentIndex,
      fromHopPosition: seg.fromHopPosition,
      toHopPosition: seg.toHopPosition,
      fromProfileId: seg.fromProfileId,
      toProfileId: seg.toProfileId,
      fromLabel: seg.fromLabel,
      toLabel: seg.toLabel,
      probePort: row?.probe_port ?? 443,
      availability: {
        pct24h: probePct24h,
        pct7d: computeAvailabilityPercent(probes, nowMs, 7 * 24 * 3_600_000),
        probeOk24h: counts24.ok,
        probeFail24h: counts24.fail,
        lastProbeAt: row?.last_probe_at ?? null,
        lastLatencyMs: row?.last_latency_ms ?? null,
        lastError: row?.last_error ?? null,
        lastErrorAt: row?.last_error_at ?? null,
        recentErrors: recentErrorEvents(probes, 8),
        timeline24h: computeProbeTimeline24h(probes, nowMs),
        effectivePct24h: onChain.effectiveAvailabilityPct24h,
      },
      onChain,
    };
  });
}

export function rollupChainTunnelHealth(
  segments: ChainSegmentMetricsDto[],
): { pct24h: number | null; segmentCount: number; unhealthySegments: number } {
  if (segments.length === 0) {
    return { pct24h: null, segmentCount: 0, unhealthySegments: 0 };
  }
  const pcts = segments.map((s) => s.availability.pct24h).filter((p): p is number => p != null);
  const effectivePcts = segments
    .map((s) => s.availability.effectivePct24h ?? s.availability.pct24h)
    .filter((p): p is number => p != null);
  const unhealthy = segments.filter((s) => {
    const e = s.availability.effectivePct24h ?? s.availability.pct24h;
    return e != null && e < 95;
  }).length;
  if (effectivePcts.length === 0 && pcts.length === 0) {
    return { pct24h: null, segmentCount: segments.length, unhealthySegments: unhealthy };
  }
  const rollupSource = effectivePcts.length > 0 ? effectivePcts : pcts;
  const avg = rollupSource.reduce((a, b) => a + b, 0) / rollupSource.length;
  return {
    pct24h: Math.round(avg * 10) / 10,
    segmentCount: segments.length,
    unhealthySegments: unhealthy,
  };
}