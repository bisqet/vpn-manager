import type { Database } from "bun:sqlite";
import { combineProbeAndOnChainPct, computeOnChainWindowStats } from "./onChainHealth";
import {
  appendOnChainHourly,
  mergeErrorBreakdown,
  parseErrorBreakdownJson,
  parseOnChainHourlyRingJson,
  pruneErrorBreakdown,
  sumOnChainWindow,
} from "./onChainHourlyRing";
import type { OnChainAggregateDelta } from "./onChainLogParser";

export function recordDistributedProfileOnChainDelta(opts: {
  db: Database;
  relayPairId: number;
  nowMs: number;
  delta: OnChainAggregateDelta;
}): void {
  const { db, relayPairId, nowMs, delta } = opts;
  const tx = db.transaction(() => {
    for (const [kind, counts] of delta.profile) {
      if (counts.requests <= 0 && counts.failures <= 0) continue;
      const row = db
        .query<
          {
            hourly_on_chain_json: string;
            on_chain_error_json: string;
            on_chain_requests_total: number;
            on_chain_failures_total: number;
          },
          [number, string]
        >(
          `SELECT hourly_on_chain_json, on_chain_error_json, on_chain_requests_total, on_chain_failures_total
           FROM relay_distributed_profile_metrics
           WHERE relay_pair_id = ? AND profile_kind = ?`,
        )
        .get(relayPairId, kind);

      let hourly = parseOnChainHourlyRingJson(row?.hourly_on_chain_json);
      hourly = appendOnChainHourly(hourly, nowMs, {
        requests: counts.requests,
        failures: counts.failures,
      });
      let errors = mergeErrorBreakdown(parseErrorBreakdownJson(row?.on_chain_error_json), counts.errors);
      errors = pruneErrorBreakdown(errors);

      const reqTotal = (row?.on_chain_requests_total ?? 0) + counts.requests;
      const failTotal = (row?.on_chain_failures_total ?? 0) + counts.failures;

      db.query(
        `INSERT INTO relay_distributed_profile_metrics (
           relay_pair_id, profile_kind, hourly_on_chain_json, on_chain_error_json,
           on_chain_requests_total, on_chain_failures_total, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(relay_pair_id, profile_kind) DO UPDATE SET
           hourly_on_chain_json = excluded.hourly_on_chain_json,
           on_chain_error_json = excluded.on_chain_error_json,
           on_chain_requests_total = excluded.on_chain_requests_total,
           on_chain_failures_total = excluded.on_chain_failures_total,
           updated_at = datetime('now')`,
      ).run(relayPairId, kind, JSON.stringify(hourly), JSON.stringify(errors), reqTotal, failTotal);
    }
  });
  tx();
}

export function recordChainSegmentOnChainDelta(opts: {
  db: Database;
  chainId: number;
  segmentIndex: number;
  nowMs: number;
  delta: { requests: number; failures: number; errors: Record<string, number> };
}): void {
  const { db, chainId, segmentIndex, nowMs, delta } = opts;
  if (delta.requests <= 0 && delta.failures <= 0) return;

  const row = db
    .query<
      {
        hourly_on_chain_json: string;
        on_chain_error_json: string;
        on_chain_requests_total: number;
        on_chain_failures_total: number;
      },
      [number, number]
    >(
      `SELECT hourly_on_chain_json, on_chain_error_json, on_chain_requests_total, on_chain_failures_total
       FROM chain_segment_tunnel_metrics WHERE chain_id = ? AND segment_index = ?`,
    )
    .get(chainId, segmentIndex);

  let hourly = parseOnChainHourlyRingJson(row?.hourly_on_chain_json);
  hourly = appendOnChainHourly(hourly, nowMs, {
    requests: delta.requests,
    failures: delta.failures,
  });
  let errors = mergeErrorBreakdown(parseErrorBreakdownJson(row?.on_chain_error_json), delta.errors);
  errors = pruneErrorBreakdown(errors);

  const reqTotal = (row?.on_chain_requests_total ?? 0) + delta.requests;
  const failTotal = (row?.on_chain_failures_total ?? 0) + delta.failures;

  db.query(
    `UPDATE chain_segment_tunnel_metrics
     SET hourly_on_chain_json = ?, on_chain_error_json = ?,
         on_chain_requests_total = ?, on_chain_failures_total = ?,
         updated_at = datetime('now')
     WHERE chain_id = ? AND segment_index = ?`,
  ).run(JSON.stringify(hourly), JSON.stringify(errors), reqTotal, failTotal, chainId, segmentIndex);
}

export type OnChainMetricsDto = {
  requests24h: number;
  failures24h: number;
  failureRatePct24h: number | null;
  successRatePct24h: number | null;
  requests7d: number;
  failures7d: number;
  failureRatePct7d: number | null;
  requestsAllTime: number;
  failuresAllTime: number;
  errorBreakdown24h: Record<string, number>;
  effectiveAvailabilityPct24h: number | null;
};

export function buildOnChainMetricsDto(opts: {
  hourlyJson: string | null | undefined;
  errorJson: string | null | undefined;
  requestsTotal: number;
  failuresTotal: number;
  probePct24h: number | null;
  nowMs: number;
}): OnChainMetricsDto {
  const hourly = parseOnChainHourlyRingJson(opts.hourlyJson);
  const w24 = sumOnChainWindow(hourly, opts.nowMs, 24);
  const w7 = sumOnChainWindow(hourly, opts.nowMs, 24 * 7);
  const from24 = computeOnChainWindowStats(w24.requests, w24.failures);
  const from7 = computeOnChainWindowStats(w7.requests, w7.failures);
  const errors = parseErrorBreakdownJson(opts.errorJson);
  return {
    requests24h: w24.requests,
    failures24h: w24.failures,
    failureRatePct24h: from24.failureRatePct,
    successRatePct24h: from24.successRatePct,
    requests7d: w7.requests,
    failures7d: w7.failures,
    failureRatePct7d: from7.failureRatePct,
    requestsAllTime: opts.requestsTotal,
    failuresAllTime: opts.failuresTotal,
    errorBreakdown24h: errors,
    effectiveAvailabilityPct24h: combineProbeAndOnChainPct(opts.probePct24h, from24.successRatePct),
  };
}