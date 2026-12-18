import type { ProbeSample } from "./types";

const MAX_SAMPLES = 240;

export function pushSample(ring: ProbeSample[], sample: ProbeSample): ProbeSample[] {
  const next = [...ring, sample];
  if (next.length > MAX_SAMPLES) {
    return next.slice(next.length - MAX_SAMPLES);
  }
  return next;
}

export function computeUptimePercent(samples: ProbeSample[]): number {
  if (samples.length === 0) return 100;
  const ok = samples.filter((s) => s.ok).length;
  return Math.round((ok / samples.length) * 1000) / 10;
}

export function computeLatencyStats(samples: ProbeSample[]): { avg: number | null; p95: number | null } {
  const latencies = samples
    .filter((s) => s.ok && s.latencyMs != null && Number.isFinite(s.latencyMs))
    .map((s) => s.latencyMs as number)
    .sort((a, b) => a - b);
  if (latencies.length === 0) return { avg: null, p95: null };
  const sum = latencies.reduce((a, b) => a + b, 0);
  const avg = Math.round(sum / latencies.length);
  const idx = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));
  return { avg, p95: latencies[idx] ?? null };
}