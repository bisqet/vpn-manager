/**
 * Fixed-size hourly traffic ring buffer for rolling upload/download totals.
 */

export type HourlyTrafficBucket = {
  /** Hour start, ISO8601 UTC. */
  hourStart: string;
  upload: number;
  download: number;
};

const MAX_BUCKETS = 24 * 7;

export function hourStartIso(nowMs: number): string {
  const d = new Date(nowMs);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

export function appendHourlyTraffic(
  ring: HourlyTrafficBucket[],
  nowMs: number,
  delta: { upload: number; download: number },
): HourlyTrafficBucket[] {
  if (delta.upload <= 0 && delta.download <= 0) return ring;
  const key = hourStartIso(nowMs);
  const idx = ring.findIndex((b) => b.hourStart === key);
  let next: HourlyTrafficBucket[];
  if (idx >= 0) {
    const cur = ring[idx]!;
    next = [...ring];
    next[idx] = {
      hourStart: key,
      upload: cur.upload + delta.upload,
      download: cur.download + delta.download,
    };
  } else {
    next = [...ring, { hourStart: key, upload: delta.upload, download: delta.download }];
  }
  next.sort((a, b) => a.hourStart.localeCompare(b.hourStart));
  if (next.length > MAX_BUCKETS) {
    return next.slice(next.length - MAX_BUCKETS);
  }
  return next;
}

export function sumTrafficWindow(
  ring: HourlyTrafficBucket[],
  nowMs: number,
  windowHours: number,
): { upload: number; download: number } {
  const cutoff = nowMs - windowHours * 3_600_000;
  let upload = 0;
  let download = 0;
  for (const b of ring) {
    const t = Date.parse(b.hourStart);
    if (Number.isNaN(t) || t < cutoff) continue;
    upload += b.upload;
    download += b.download;
  }
  return { upload, download };
}

export function parseHourlyTrafficRingJson(raw: string | null | undefined): HourlyTrafficBucket[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: HourlyTrafficBucket[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const hourStart = (item as { hourStart?: unknown }).hourStart;
      const upload = (item as { upload?: unknown }).upload;
      const download = (item as { download?: unknown }).download;
      if (typeof hourStart !== "string" || !hourStart) continue;
      const u = typeof upload === "number" && upload > 0 ? Math.floor(upload) : 0;
      const d = typeof download === "number" && download > 0 ? Math.floor(download) : 0;
      out.push({ hourStart, upload: u, download: d });
    }
    return out;
  } catch {
    return [];
  }
}