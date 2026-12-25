import type { TrafficDelta } from "../relay/relayTrafficCollector";

const INBOUND_TRAFFIC_STAT_RE = /^inbound>>>(.+?)>>>traffic>>>(uplink|downlink)$/;

function readStatArray(parsed: Record<string, unknown>): unknown[] | null {
  const stats = parsed.stat ?? parsed.stats;
  return Array.isArray(stats) ? stats : null;
}

/** Inbound tags present in statsquery output (including zero-valued counters). */
export function listXrayInboundTagsFromStatsOutput(stdout: string): Set<string> {
  const result = new Set<string>();
  const trimmed = stdout.trim();
  if (!trimmed) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  const stats = readStatArray(parsed as Record<string, unknown>);
  if (!stats) return result;
  for (const item of stats) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const m = name.match(INBOUND_TRAFFIC_STAT_RE);
    if (m?.[1]) result.add(m[1]);
  }
  return result;
}

function safeNonNegativeInt(raw: unknown): number {
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Parse Xray StatsService JSON for `inbound>>><tag>>>traffic>>>uplink|downlink` counters.
 */
export function parseXrayInboundStatsQueryOutput(stdout: string): Map<string, TrafficDelta> {
  const result = new Map<string, TrafficDelta>();
  const trimmed = stdout.trim();
  if (!trimmed) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  const stats = readStatArray(parsed as Record<string, unknown>);
  if (!stats) return result;

  for (const item of stats) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const m = name.match(INBOUND_TRAFFIC_STAT_RE);
    if (!m) continue;
    const inboundTag = m[1]!;
    const dir = m[2]!;
    const val = safeNonNegativeInt((item as { value?: unknown }).value);
    if (val <= 0) continue;
    const cur = result.get(inboundTag) ?? { upload: 0, download: 0 };
    if (dir === "uplink") cur.upload += val;
    else cur.download += val;
    result.set(inboundTag, cur);
  }
  return result;
}

/**
 * Sum all per-user traffic counters from Xray statsquery user>>> output.
 */
export function sumUserTrafficTotals(stdout: string): TrafficDelta {
  const trimmed = stdout.trim();
  if (!trimmed) return { upload: 0, download: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { upload: 0, download: 0 };
  }
  if (!parsed || typeof parsed !== "object") return { upload: 0, download: 0 };
  const stats = (parsed as { stat?: unknown }).stat;
  if (!Array.isArray(stats)) return { upload: 0, download: 0 };
  const USER_RE = /^user>>>(.+?)>>>traffic>>>(uplink|downlink)$/;
  let upload = 0;
  let download = 0;
  for (const item of stats) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const m = name.match(USER_RE);
    if (!m) continue;
    const val = safeNonNegativeInt((item as { value?: unknown }).value);
    if (m[2] === "uplink") upload += val;
    else download += val;
  }
  return { upload, download };
}