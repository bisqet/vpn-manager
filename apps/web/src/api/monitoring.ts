import { apiFetch } from "./client";

export type MonitoringEventFlags = {
  serverDownRecovery: boolean;
  backboneDegradation: boolean;
  cdnFallbackFailure: boolean;
  highResourceUsage: boolean;
  scheduledSummary: boolean;
};

export type DiscordMonitoringDto = {
  enabled: boolean;
  webhookUrlConfigured: boolean;
  webhookUrlMasked: string | null;
  botTokenConfigured: boolean;
  botTokenMasked: string | null;
  channelId: string;
  channelIdMasked: string;
  probeIntervalSec: number;
  alertThreshold: number;
  alertCooldownSec: number;
  config: {
    events: MonitoringEventFlags;
    summary:
      | { mode: "interval_hours"; intervalHours: number }
      | { mode: "daily_utc"; hourUtc: number; minuteUtc: number };
    resourceThresholds: { cpuPercent: number; ramPercent: number; diskPercent: number };
    latencyDegradeMs: number;
  };
  updatedAt: string;
};

export type MonitoringStatusDto = {
  enabled: boolean;
  probeIntervalSec: number;
  lastTickAt: string | null;
  targets: {
    target: { kind: string; id: string };
    label: string;
    host: string;
    uptimePercent: number;
    avgLatencyMs: number | null;
    p95LatencyMs: number | null;
    dropCount: number;
    alertState: string;
  }[];
};

export const monitoringDiscordQueryKey = ["monitoring", "discord"] as const;
export const monitoringStatusQueryKey = ["monitoring", "status"] as const;

export function fetchMonitoringDiscord() {
  return apiFetch<DiscordMonitoringDto>("/api/monitoring/discord");
}

export function putMonitoringDiscord(body: Record<string, unknown>) {
  return apiFetch<DiscordMonitoringDto>("/api/monitoring/discord", { method: "PUT", body });
}

export function sendMonitoringTest() {
  return apiFetch<{ ok: boolean }>("/api/monitoring/discord/test", { method: "POST" });
}

export function fetchMonitoringStatus() {
  return apiFetch<MonitoringStatusDto>("/api/monitoring/status");
}

export function sendMonitoringReportNow() {
  return apiFetch<{ ok: boolean }>("/api/monitoring/report-now", { method: "POST" });
}