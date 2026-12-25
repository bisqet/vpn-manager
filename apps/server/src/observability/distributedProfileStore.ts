import type { Database } from "bun:sqlite";
import { PROFILE_LABELS, type RelayProfileKind } from "../relay/relayProfileNames";
import {
  appendHourlyTraffic,
  parseHourlyTrafficRingJson,
  sumTrafficWindow,
} from "./hourlyTrafficRing";
import type { DistributedProfileKind, DistributedProfileTrafficSample } from "./distributedProfileAggregate";
import type { DistributedProfileProbeResult } from "./distributedProfileAggregate";
import {
  computeAvailabilityPercent,
  computeProbeTimeline24h,
  countProbeOutcomes,
  parseProbeSampleRingJson,
  pushProbeSample,
  recentErrorEvents,
  type ProbeOutcomeSample,
} from "./probeSampleRing";
import { buildOnChainMetricsDto, type OnChainMetricsDto } from "./onChainRecord";

export type DistributedProfileMetricsDto = {
  profileKind: RelayProfileKind;
  label: string;
  enabled: boolean;
  traffic: {
    upload24h: number;
    download24h: number;
    total24h: number;
    upload7d: number;
    download7d: number;
    total7d: number;
    uploadAllTime: number;
    downloadAllTime: number;
    totalAllTime: number;
    sinceResetAt: string | null;
  };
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
    /** min(probe uptime, on-chain success) when request samples exist */
    effectivePct24h: number | null;
  };
  onChain: OnChainMetricsDto;
};

type MetricsRow = {
  relay_pair_id: number;
  profile_kind: string;
  upload_bytes_total: number;
  download_bytes_total: number;
  hourly_traffic_json: string;
  probe_samples_json: string;
  last_probe_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_latency_ms: number | null;
  stats_reset_at: string | null;
  hourly_on_chain_json: string;
  on_chain_error_json: string;
  on_chain_requests_total: number;
  on_chain_failures_total: number;
};

export function recordDistributedProfileObservability(opts: {
  db: Database;
  relayPairId: number;
  nowMs: number;
  probedAt: string;
  traffic: DistributedProfileTrafficSample;
  probes: DistributedProfileProbeResult[];
  enabledKinds: Set<DistributedProfileKind>;
}): void {
  const { db, relayPairId, nowMs, probedAt, traffic, probes, enabledKinds } = opts;

  const tx = db.transaction(() => {
    for (const kind of enabledKinds) {
      const delta = traffic.get(kind) ?? { upload: 0, download: 0 };
      const probe = probes.find((p) => p.kind === kind);
      const existing = db
        .query<MetricsRow, [number, string]>(
          `SELECT relay_pair_id, profile_kind, upload_bytes_total, download_bytes_total,
                  hourly_traffic_json, probe_samples_json, last_probe_at, last_error, last_error_at,
                  last_latency_ms, stats_reset_at
           FROM relay_distributed_profile_metrics
           WHERE relay_pair_id = ? AND profile_kind = ?`,
        )
        .get(relayPairId, kind);

      let hourly = parseHourlyTrafficRingJson(existing?.hourly_traffic_json);
      if (delta.upload > 0 || delta.download > 0) {
        hourly = appendHourlyTraffic(hourly, nowMs, delta);
      }

      let probeRing = parseProbeSampleRingJson(existing?.probe_samples_json);
      if (probe) {
        const sample: ProbeOutcomeSample = {
          at: probedAt,
          ok: probe.ok,
          latencyMs: probe.latencyMs,
          error: probe.error,
        };
        probeRing = pushProbeSample(probeRing, sample);
      }

      const uploadTotal = (existing?.upload_bytes_total ?? 0) + delta.upload;
      const downloadTotal = (existing?.download_bytes_total ?? 0) + delta.download;

      db.query(
        `INSERT INTO relay_distributed_profile_metrics (
           relay_pair_id, profile_kind, upload_bytes_total, download_bytes_total,
           hourly_traffic_json, probe_samples_json, last_probe_at, last_error, last_error_at,
           last_latency_ms, stats_reset_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(relay_pair_id, profile_kind) DO UPDATE SET
           upload_bytes_total = excluded.upload_bytes_total,
           download_bytes_total = excluded.download_bytes_total,
           hourly_traffic_json = excluded.hourly_traffic_json,
           probe_samples_json = excluded.probe_samples_json,
           last_probe_at = COALESCE(excluded.last_probe_at, relay_distributed_profile_metrics.last_probe_at),
           last_error = CASE WHEN excluded.last_error IS NOT NULL THEN excluded.last_error ELSE relay_distributed_profile_metrics.last_error END,
           last_error_at = CASE WHEN excluded.last_error_at IS NOT NULL THEN excluded.last_error_at ELSE relay_distributed_profile_metrics.last_error_at END,
           last_latency_ms = COALESCE(excluded.last_latency_ms, relay_distributed_profile_metrics.last_latency_ms),
           updated_at = datetime('now')`,
      ).run(
        relayPairId,
        kind,
        uploadTotal,
        downloadTotal,
        JSON.stringify(hourly),
        JSON.stringify(probeRing),
        probe ? probedAt : existing?.last_probe_at ?? null,
        probe && !probe.ok ? probe.error : existing?.last_error ?? null,
        probe && !probe.ok ? probedAt : existing?.last_error_at ?? null,
        probe?.latencyMs ?? existing?.last_latency_ms ?? null,
        existing?.stats_reset_at ?? null,
      );
    }
  });
  tx();
}

export function resetDistributedProfileMetrics(db: Database, relayPairId: number, kinds?: RelayProfileKind[]): void {
  const resetAt = new Date().toISOString();
  if (kinds && kinds.length > 0) {
    for (const kind of kinds) {
      db.query(
        `UPDATE relay_distributed_profile_metrics
         SET upload_bytes_total = 0, download_bytes_total = 0, hourly_traffic_json = '[]',
             stats_reset_at = ?, updated_at = datetime('now')
         WHERE relay_pair_id = ? AND profile_kind = ?`,
      ).run(resetAt, relayPairId, kind);
    }
    return;
  }
  db.query(
    `UPDATE relay_distributed_profile_metrics
     SET upload_bytes_total = 0, download_bytes_total = 0, hourly_traffic_json = '[]',
         stats_reset_at = ?, updated_at = datetime('now')
     WHERE relay_pair_id = ?`,
  ).run(resetAt, relayPairId);
}

export function listDistributedProfileMetrics(
  db: Database,
  relayPairId: number,
  enabledKinds: Set<DistributedProfileKind>,
  nowMs: number,
): DistributedProfileMetricsDto[] {
  const rows = db
    .query<MetricsRow, [number]>(
      `SELECT relay_pair_id, profile_kind, upload_bytes_total, download_bytes_total,
              hourly_traffic_json, probe_samples_json, last_probe_at, last_error, last_error_at,
              last_latency_ms, stats_reset_at,
              hourly_on_chain_json, on_chain_error_json, on_chain_requests_total, on_chain_failures_total
       FROM relay_distributed_profile_metrics
       WHERE relay_pair_id = ?`,
    )
    .all(relayPairId);

  const byKind = new Map(rows.map((r) => [r.profile_kind, r]));
  const out: DistributedProfileMetricsDto[] = [];

  for (const kind of enabledKinds) {
    const row = byKind.get(kind);
    const hourly = parseHourlyTrafficRingJson(row?.hourly_traffic_json);
    const w24 = sumTrafficWindow(hourly, nowMs, 24);
    const w7 = sumTrafficWindow(hourly, nowMs, 24 * 7);
    const probes = parseProbeSampleRingJson(row?.probe_samples_json);
    const counts24 = countProbeOutcomes(probes, nowMs, 24 * 3_600_000);
    const uploadAll = row?.upload_bytes_total ?? 0;
    const downloadAll = row?.download_bytes_total ?? 0;
    const probePct24h = computeAvailabilityPercent(probes, nowMs, 24 * 3_600_000);
    const onChain = buildOnChainMetricsDto({
      hourlyJson: row?.hourly_on_chain_json,
      errorJson: row?.on_chain_error_json,
      requestsTotal: row?.on_chain_requests_total ?? 0,
      failuresTotal: row?.on_chain_failures_total ?? 0,
      probePct24h,
      nowMs,
    });
    out.push({
      profileKind: kind,
      label: PROFILE_LABELS[kind],
      enabled: true,
      traffic: {
        upload24h: w24.upload,
        download24h: w24.download,
        total24h: w24.upload + w24.download,
        upload7d: w7.upload,
        download7d: w7.download,
        total7d: w7.upload + w7.download,
        uploadAllTime: uploadAll,
        downloadAllTime: downloadAll,
        totalAllTime: uploadAll + downloadAll,
        sinceResetAt: row?.stats_reset_at ?? null,
      },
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
    });
  }

  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}