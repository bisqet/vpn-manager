/**
 * Hourly ring buffer for routed request and on-chain failure counters.
 */

export type OnChainHourlyBucket = {
  hourStart: string;
  requests: number;
  failures: number;
};

const MAX_BUCKETS = 24 * 7;

export function hourStartIso(nowMs: number): string {
  const d = new Date(nowMs);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

export function appendOnChainHourly(
  ring: OnChainHourlyBucket[],
  nowMs: number,
  delta: { requests: number; failures: number },
): OnChainHourlyBucket[] {
  if (delta.requests <= 0 && delta.failures <= 0) return ring;
  const key = hourStartIso(nowMs);
  const idx = ring.findIndex((b) => b.hourStart === key);
  let next: OnChainHourlyBucket[];
  if (idx >= 0) {
    const cur = ring[idx]!;
    next = [...ring];
    next[idx] = {
      hourStart: key,
      requests: cur.requests + delta.requests,
      failures: cur.failures + delta.failures,
    };
  } else {
    next = [
      ...ring,
      { hourStart: key, requests: delta.requests, failures: delta.failures },
    ];
  }
  next.sort((a, b) => a.hourStart.localeCompare(b.hourStart));
  if (next.length > MAX_BUCKETS) {
    return next.slice(next.length - MAX_BUCKETS);
  }
  return next;
}

export function sumOnChainWindow(
  ring: OnChainHourlyBucket[],
  nowMs: number,
  windowHours: number,
): { requests: number; failures: number } {
  const cutoff = nowMs - windowHours * 3_600_000;
  let requests = 0;
  let failures = 0;
  for (const b of ring) {
    const t = Date.parse(b.hourStart);
    if (Number.isNaN(t) || t < cutoff) continue;
    requests += b.requests;
    failures += b.failures;
  }
  return { requests, failures };
}

export function failureRatePercent(requests: number, failures: number): number | null {
  if (requests <= 0) return null;
  const rate = (failures / requests) * 100;
  return Math.round(rate * 10) / 10;
}

export function parseOnChainHourlyRingJson(raw: string | null | undefined): OnChainHourlyBucket[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: OnChainHourlyBucket[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const hourStart = (item as { hourStart?: unknown }).hourStart;
      const requests = (item as { requests?: unknown }).requests;
      const failures = (item as { failures?: unknown }).failures;
      if (typeof hourStart !== "string" || !hourStart) continue;
      const r = typeof requests === "number" && requests > 0 ? Math.floor(requests) : 0;
      const f = typeof failures === "number" && failures > 0 ? Math.floor(failures) : 0;
      out.push({ hourStart, requests: r, failures: f });
    }
    return out;
  } catch {
    return [];
  }
}

export type OnChainErrorBreakdown = Record<string, number>;

export function mergeErrorBreakdown(
  base: OnChainErrorBreakdown,
  delta: OnChainErrorBreakdown,
): OnChainErrorBreakdown {
  const next = { ...base };
  for (const [key, count] of Object.entries(delta)) {
    if (count <= 0) continue;
    next[key] = (next[key] ?? 0) + count;
  }
  return next;
}

export function pruneErrorBreakdown(
  breakdown: OnChainErrorBreakdown,
  keepTop = 24,
): OnChainErrorBreakdown {
  const entries = Object.entries(breakdown).filter(([, c]) => c > 0);
  entries.sort((a, b) => b[1] - a[1]);
  const out: OnChainErrorBreakdown = {};
  for (const [k, v] of entries.slice(0, keepTop)) {
    out[k] = v;
  }
  return out;
}

export function parseErrorBreakdownJson(raw: string | null | undefined): OnChainErrorBreakdown {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: OnChainErrorBreakdown = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && v > 0) out[k] = Math.floor(v);
    }
    return out;
  } catch {
    return {};
  }
}