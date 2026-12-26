import { describe, expect, test } from "bun:test";
import { computeProbeTimeline24h, type ProbeOutcomeSample } from "./probeSampleRing";

const BUCKET_MS = 86_400_000 / 48;

function sample(at: string, ok: boolean): ProbeOutcomeSample {
  return { at, ok, latencyMs: ok ? 10 : null, error: ok ? null : "fail" };
}

describe("computeProbeTimeline24h", () => {
  const windowEnd = Date.parse("2026-12-22T12:00:00.000Z");
  const windowStart = windowEnd - 86_400_000;

  test("mixed pass/fail bucket uses proportional downtime not full 30 minutes", () => {
    const bs = windowStart + 10 * BUCKET_MS;
    const mid = new Date(bs + BUCKET_MS / 4).toISOString();
    const later = new Date(bs + BUCKET_MS / 2).toISOString();
    const tl = computeProbeTimeline24h(
      [
        sample(mid, true),
        sample(later, false),
        sample(new Date(bs + (3 * BUCKET_MS) / 4).toISOString(), true),
        sample(new Date(bs + BUCKET_MS - 5000).toISOString(), false),
      ],
      windowEnd,
    );
    const bucket = tl[10]!;
    expect(bucket.status).toBe("outage");
    expect(bucket.downtime_s).toBe(900);
    expect(bucket.downtime_s).toBeLessThan(1800);
  });

  test("full-failure bucket uses full bucket elapsed seconds", () => {
    const bs = windowStart + 5 * BUCKET_MS;
    const tl = computeProbeTimeline24h(
      [
        sample(new Date(bs + 1000).toISOString(), false),
        sample(new Date(bs + 2000).toISOString(), false),
      ],
      windowEnd,
    );
    const bucket = tl[5]!;
    expect(bucket.status).toBe("outage");
    expect(bucket.downtime_s).toBe(1800);
  });

  test("downtime is capped to elapsed bucket time at nowMs", () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const slidingStart = nowMs - 86_400_000;
    const bs = slidingStart + 47 * BUCKET_MS;
    const tl = computeProbeTimeline24h([sample(new Date(bs + 60_000).toISOString(), false)], nowMs);
    const bucket = tl[47]!;
    const bucketElapsedS = Math.round(
      (Math.min(Date.parse(bucket.end_ts), nowMs) - Date.parse(bucket.start_ts)) / 1000,
    );
    expect(bucket.status).toBe("outage");
    expect(bucket.downtime_s).toBe(bucketElapsedS);
    expect(bucket.downtime_s).toBeLessThanOrEqual(1800);
  });

  test("all-ok bucket has zero downtime", () => {
    const bs = windowStart + 20 * BUCKET_MS;
    const tl = computeProbeTimeline24h(
      [
        sample(new Date(bs + 1000).toISOString(), true),
        sample(new Date(bs + 2000).toISOString(), true),
      ],
      windowEnd,
    );
    expect(tl[20]!.status).toBe("ok");
    expect(tl[20]!.downtime_s).toBe(0);
  });
});