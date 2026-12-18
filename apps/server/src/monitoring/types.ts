export type MonitoringEventFlags = {
  serverDownRecovery: boolean;
  backboneDegradation: boolean;
  cdnFallbackFailure: boolean;
  highResourceUsage: boolean;
  scheduledSummary: boolean;
};

export type MonitoringSummarySchedule =
  | { mode: "interval_hours"; intervalHours: number }
  | { mode: "daily_utc"; hourUtc: number; minuteUtc: number };

export type MonitoringResourceThresholds = {
  cpuPercent: number;
  ramPercent: number;
  diskPercent: number;
};

export type DiscordMonitoringConfigJson = {
  events: MonitoringEventFlags;
  summary: MonitoringSummarySchedule;
  resourceThresholds: MonitoringResourceThresholds;
  /** Latency above this (ms) counts as backbone/tunnel degradation when paired with success. */
  latencyDegradeMs: number;
};

export const DEFAULT_MONITORING_CONFIG_JSON: DiscordMonitoringConfigJson = {
  events: {
    serverDownRecovery: true,
    backboneDegradation: true,
    cdnFallbackFailure: true,
    highResourceUsage: true,
    scheduledSummary: true,
  },
  summary: { mode: "interval_hours", intervalHours: 24 },
  resourceThresholds: { cpuPercent: 90, ramPercent: 90, diskPercent: 90 },
  latencyDegradeMs: 500,
};

export type MonitoredTargetKind = "vpn_profile" | "relay_entry" | "relay_exit" | "cdn_fallback";

export type MonitoredTargetId = {
  kind: MonitoredTargetKind;
  id: string;
};

export function targetKey(t: MonitoredTargetId): string {
  return `${t.kind}:${t.id}`;
}

export type ProbeSample = {
  at: string;
  ok: boolean;
  latencyMs: number | null;
  detail: string | null;
};

export type TargetRuntimeStatus = {
  target: MonitoredTargetId;
  label: string;
  host: string;
  lastSample: ProbeSample | null;
  consecutiveFailures: number;
  uptimePercent: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  dropCount: number;
  lastOutageDurationMs: number | null;
  alertState: "healthy" | "degraded" | "down" | "cooldown";
};

export type MonitoringStatusDto = {
  enabled: boolean;
  probeIntervalSec: number;
  lastTickAt: string | null;
  targets: TargetRuntimeStatus[];
};