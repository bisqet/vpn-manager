import type { BackboneTimelineBucket } from "../relay/xrayTieredBackbone/backboneAvailability";

export type ProbeOutcomeSample = {
  at: string;
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
};

const MAX_PROBE_SAMPLES = 24 * 7 * 12;

export function pushProbeSample(ring: ProbeOutcomeSample[], sample: ProbeOutcomeSample): ProbeOutcomeSample[] {
  const next = [...ring, sample];
  if (next.length > MAX_PROBE_SAMPLES) return next.slice(next.length - MAX_PROBE_SAMPLES);
  return next;
}

export function parseProbeSampleRingJson(raw: string | null | undefined): ProbeOutcomeSample[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ProbeOutcomeSample[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const at = (item as { at?: unknown }).at;
      const ok = (item as { ok?: unknown }).ok;
      if (typeof at !== "string" || typeof ok !== "boolean") continue;
      const latencyMs = (item as { latencyMs?: unknown }).latencyMs;
      const error = (item as { error?: unknown }).error;
      out.push({
        at,
        ok,
        latencyMs: typeof latencyMs === "number" && Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
        error: typeof error === "string" && error ? error.slice(0, 200) : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function computeAvailabilityPercent(samples: ProbeOutcomeSample[], nowMs: number, windowMs: number): number | null {
  const cutoff = nowMs - windowMs;
  const window = samples.filter((s) => {
    const t = Date.parse(s.at);
    return !Number.isNaN(t) && t >= cutoff;
  });
  if (window.length === 0) return null;
  const ok = window.filter((s) => s.ok).length;
  return Math.round((ok / window.length) * 1000) / 10;
}

export function countProbeOutcomes(
  samples: ProbeOutcomeSample[],
  nowMs: number,
  windowMs: number,
): { ok: number; fail: number } {
  const cutoff = nowMs - windowMs;
  let ok = 0;
  let fail = 0;
  for (const s of samples) {
    const t = Date.parse(s.at);
    if (Number.isNaN(t) || t < cutoff) continue;
    if (s.ok) ok += 1;
    else fail += 1;
  }
  return { ok, fail };
}

const MS_DAY = 86_400_000;

/** Compact availability timeline (48 × 30m buckets) from probe samples. */
export function computeProbeTimeline24h(samples: ProbeOutcomeSample[], nowMs: number, buckets = 48): BackboneTimelineBucket[] {
  const span = MS_DAY / buckets;
  const windowStart = nowMs - MS_DAY;
  let firstTs = Number.POSITIVE_INFINITY;
  for (const s of samples) {
    const t = Date.parse(s.at);
    if (!Number.isNaN(t) && t < firstTs) firstTs = t;
  }
  const out: BackboneTimelineBucket[] = [];
  for (let i = 0; i < buckets; i++) {
    const bs = windowStart + i * span;
    const be = bs + span;
    const inBucket = samples.filter((s) => {
      const t = Date.parse(s.at);
      return !Number.isNaN(t) && t >= bs && t < be;
    });
    const fails = inBucket.filter((s) => !s.ok).length;
    const hasData = inBucket.length > 0;
    const effectiveEndMs = Math.min(be, nowMs);
    const bucketElapsedS = Math.max(0, (effectiveEndMs - bs) / 1000);
    const status: BackboneTimelineBucket["status"] = !hasData
      ? effectiveEndMs >= firstTs
        ? "ok"
        : "no_data"
      : fails > 0
        ? "outage"
        : "ok";
    const downtime_s =
      hasData && fails > 0
        ? Math.round((fails / inBucket.length) * bucketElapsedS)
        : 0;
    out.push({
      start_ts: new Date(bs).toISOString(),
      end_ts: new Date(be).toISOString(),
      status,
      downtime_s,
      outages: fails > 0 ? 1 : 0,
    });
  }
  return out;
}

export function recentErrorEvents(
  samples: ProbeOutcomeSample[],
  limit: number,
): Array<{ at: string; error: string }> {
  const errs: Array<{ at: string; error: string }> = [];
  for (let i = samples.length - 1; i >= 0 && errs.length < limit; i--) {
    const s = samples[i]!;
    if (s.ok || !s.error) continue;
    errs.push({ at: s.at, error: s.error });
  }
  return errs;
}