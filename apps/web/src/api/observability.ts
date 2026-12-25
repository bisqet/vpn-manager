import { apiFetch } from "./client";

export type OnChainMetrics = {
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

export type DistributedProfileMetrics = {
  profileKind: string;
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
    timeline24h: Array<{
      start_ts: string;
      end_ts: string;
      status: "ok" | "outage" | "no_data";
      downtime_s: number;
      outages: number;
    }>;
    effectivePct24h: number | null;
  };
  onChain: OnChainMetrics;
};

export type ChainSegmentTunnelMetrics = {
  chainId: number;
  segmentIndex: number;
  fromHopPosition: number;
  toHopPosition: number;
  fromProfileId: number;
  toProfileId: number;
  fromLabel: string;
  toLabel: string;
  probePort: number;
  availability: DistributedProfileMetrics["availability"];
  onChain: OnChainMetrics;
};

export async function fetchRelayDistributedProfiles(relayPairId: number): Promise<{
  relayPairId: number;
  profiles: DistributedProfileMetrics[];
  collectedAt: string;
}> {
  return apiFetch(`/api/observability/relay-pairs/${relayPairId}/distributed-profiles`);
}

export async function fetchChainSegmentTunnels(chainId: number): Promise<{
  chainId: number;
  hopCount: number;
  segments: ChainSegmentTunnelMetrics[];
  rollup: { pct24h: number | null; segmentCount: number; unhealthySegments: number };
  collectedAt: string;
}> {
  return apiFetch(`/api/observability/chains/${chainId}/segment-tunnels`);
}

export async function refreshChainSegmentTunnels(chainId: number) {
  return apiFetch(`/api/observability/chains/${chainId}/segment-tunnels/refresh`, { method: "POST" });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(2)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatTrafficPair(upload: number, download: number): string {
  return `${formatBytes(upload)} ↑ ${formatBytes(download)} ↓`;
}