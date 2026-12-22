import {
  normalizeTierStats,
  rankDirectTiersByStability,
  tierStabilitySummaries,
  type BackboneStabilityState,
  type TierStabilityRecord,
} from "./backboneStability";
import type { BackboneTierId } from "./tiers";
import { isCdnBackboneTier } from "./tiers";

export type BackboneEventType =
  | "outage_start"
  | "outage_end"
  | "tier_switch"
  | "probe_ok"
  | "probe_fail"
  | "heartbeat";

export type BackboneEvent = {
  ts: string;
  type: BackboneEventType;
  tier?: string;
  from_tier?: string;
  to_tier?: string;
  reason?: string;
  method?: string;
  duration_s?: number;
  resolved_by?: string;
  latency_ms?: number | null;
};

export type BackboneWatchdogStateFile = BackboneStabilityState & {
  active_tier?: string;
  open_outage_started_at?: string | null;
  consecutive_active_failures?: number;
  recovery_elapsed_s?: number;
  tier_stats?: Partial<Record<string, Partial<TierStabilityRecord>>>;
};

export type BackboneTierStabilitySummary = {
  tier: string;
  rank: number;
  score: number;
  probe_ok: number;
  probe_fail: number;
  active_failures: number;
  latency_ewma_ms: number | null;
  last_fail_at: string | null;
};

export type BackboneChainStatus = {
  active_tier: string | null;
  status: "healthy" | "degraded" | "cdn_fallback" | "outage" | "unknown";
  ongoing_outage: boolean;
  last_probe_at: string | null;
  last_latency_ms: number | null;
  uptime_24h_pct: number | null;
  uptime_7d_pct: number | null;
  outage_count_24h: number;
  downtime_seconds_24h: number;
  outage_count_7d: number;
  downtime_seconds_7d: number;
  recent_events: BackboneEvent[];
  dynamic_tier_rank: string[];
  tier_stability: BackboneTierStabilitySummary[];
  timeline_24h: BackboneTimelineBucket[];
};

export type BackboneTimelineBucket = {
  start_ts: string;
  end_ts: string;
  status: "ok" | "outage" | "no_data";
  downtime_s: number;
  outages: number;
};

const MS_DAY = 86_400_000;

export function computeBackboneTimeline24h(
  events: BackboneEvent[],
  nowMs: number,
  openOutageStartMs: number | null,
  buckets = 48,
): BackboneTimelineBucket[] {
  const span = MS_DAY / buckets;
  const windowStart = nowMs - MS_DAY;
  const intervals = outagesFromEvents(events, 0, nowMs).filter((i) => i.end > windowStart);
  if (openOutageStartMs != null && !intervals.some((i) => i.end >= nowMs)) {
    intervals.push({ start: openOutageStartMs, end: nowMs });
  }
  let firstTs = Number.POSITIVE_INFINITY;
  for (const e of events) {
    const t = Date.parse(e.ts);
    if (!Number.isNaN(t) && t < firstTs) firstTs = t;
  }
  const out: BackboneTimelineBucket[] = [];
  for (let i = 0; i < buckets; i++) {
    const bs = windowStart + i * span;
    const be = bs + span;
    const overlapping = intervals
      .filter((iv) => iv.start < be && iv.end > bs)
      .map((iv) => ({ start: Math.max(iv.start, bs), end: Math.min(iv.end, be) }));
    const down = mergeDowntimeSeconds(overlapping);
    const status: BackboneTimelineBucket["status"] =
      overlapping.length > 0 ? "outage" : be >= firstTs ? "ok" : "no_data";
    out.push({
      start_ts: new Date(bs).toISOString(),
      end_ts: new Date(be).toISOString(),
      status,
      downtime_s: Math.round(down),
      outages: overlapping.length,
    });
  }
  return out;
}

export function parseBackboneEventsJsonl(raw: string): BackboneEvent[] {
  const out: BackboneEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as BackboneEvent);
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

export function pruneBackboneEventsLines(
  lines: string[],
  opts?: { maxLines?: number; maxAgeDays?: number; nowMs?: number },
): string[] {
  const maxLines = opts?.maxLines ?? 10_000;
  const maxAgeDays = opts?.maxAgeDays ?? 30;
  const nowMs = opts?.nowMs ?? Date.now();
  const cutoff = nowMs - maxAgeDays * MS_DAY;
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as { ts?: string };
      const t = ev.ts ? Date.parse(ev.ts) : nowMs;
      if (!Number.isNaN(t) && t >= cutoff) kept.push(trimmed);
    } catch {
      kept.push(trimmed);
    }
  }
  return kept.length > maxLines ? kept.slice(-maxLines) : kept;
}

type OutageInterval = { start: number; end: number };

function outagesFromEvents(events: BackboneEvent[], windowStartMs: number, nowMs: number): OutageInterval[] {
  const intervals: OutageInterval[] = [];
  let openStart: number | null = null;
  for (const ev of events) {
    const t = Date.parse(ev.ts);
    if (Number.isNaN(t) || t < windowStartMs) continue;
    if (ev.type === "outage_start") {
      openStart = t;
    } else if (ev.type === "outage_end" && openStart != null) {
      const end = Math.min(t, nowMs);
      intervals.push({ start: openStart, end });
      openStart = null;
    }
  }
  if (openStart != null) {
    intervals.push({ start: openStart, end: nowMs });
  }
  return intervals;
}

function mergeDowntimeSeconds(intervals: OutageInterval[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  let total = 0;
  let cur = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    if (next.start <= cur.end) {
      cur = { start: cur.start, end: Math.max(cur.end, next.end) };
    } else {
      total += (cur.end - cur.start) / 1000;
      cur = next;
    }
  }
  total += (cur.end - cur.start) / 1000;
  return total;
}

function monitoredSpanMs(events: BackboneEvent[], windowStartMs: number, nowMs: number): number {
  const markers = events.filter((e) => {
    if (!["probe_ok", "probe_fail", "heartbeat"].includes(e.type)) return false;
    const t = Date.parse(e.ts);
    return !Number.isNaN(t) && t >= windowStartMs && t <= nowMs;
  });
  if (markers.length === 0) return 0;
  return nowMs - windowStartMs;
}

function uptimePct(events: BackboneEvent[], windowMs: number, nowMs: number): number | null {
  const windowStart = nowMs - windowMs;
  const monitored = monitoredSpanMs(events, windowStart, nowMs);
  if (monitored <= 0) return null;
  const outages = outagesFromEvents(events, windowStart, nowMs);
  const down = mergeDowntimeSeconds(outages);
  const up = Math.max(0, monitored / 1000 - down);
  return Math.min(100, Math.max(0, (up / (monitored / 1000)) * 100));
}

export function resolveBackboneStabilityView(
  state: BackboneWatchdogStateFile | null,
  configuredTiers: BackboneTierId[],
  nowMs: number,
): { dynamicRank: BackboneTierId[]; tierStability: BackboneTierStabilitySummary[] } {
  const defaultLadder = configuredTiers.filter((t) => !isCdnBackboneTier(t));
  const directConfigured = defaultLadder.length > 0 ? defaultLadder : ([] as BackboneTierId[]);
  const stats = normalizeTierStats(state?.tier_stats, directConfigured);
  const dynamicRank =
    state?.dynamic_rank?.filter((t): t is BackboneTierId =>
      directConfigured.includes(t as BackboneTierId),
    ) ??
    rankDirectTiersByStability(configuredTiers, stats, directConfigured, nowMs);
  const tierStability = tierStabilitySummaries(dynamicRank, stats, directConfigured, nowMs);
  return { dynamicRank, tierStability };
}

export function computeBackboneChainStatus(opts: {
  events: BackboneEvent[];
  state: BackboneWatchdogStateFile | null;
  now?: Date;
  configuredTiers?: BackboneTierId[];
}): BackboneChainStatus {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const state = opts.state ?? {};
  const events = [...opts.events].sort((a, b) => a.ts.localeCompare(b.ts));
  const active = state.active_tier ?? null;

  const lastProbe = [...events]
    .reverse()
    .find((e) => e.type === "probe_ok" || e.type === "probe_fail" || e.type === "heartbeat");

  let status: BackboneChainStatus["status"] = "unknown";
  const ongoing = Boolean(state.open_outage_started_at);
  if (active && isCdnBackboneTier(active as BackboneTierId)) {
    status = "cdn_fallback";
  } else if (ongoing) {
    status = "outage";
  } else if (lastProbe?.type === "probe_ok") {
    status = "healthy";
  } else if (lastProbe?.type === "probe_fail") {
    status = "degraded";
  }

  const recent = events.slice(-40).reverse().slice(0, 20);

  const window24 = MS_DAY;
  const window7 = 7 * MS_DAY;
  const outages24 = outagesFromEvents(events, nowMs - window24, nowMs);
  const outages7 = outagesFromEvents(events, nowMs - window7, nowMs);

  let downtime24 = mergeDowntimeSeconds(outages24);
  let downtime7 = mergeDowntimeSeconds(outages7);
  if (ongoing && state.open_outage_started_at) {
    const openMs = Date.parse(state.open_outage_started_at);
    if (!Number.isNaN(openMs)) {
      const extra = (nowMs - openMs) / 1000;
      if (openMs >= nowMs - window24) downtime24 += extra;
      if (openMs >= nowMs - window7) downtime7 += extra;
    }
  }

  const configured =
    opts.configuredTiers ??
    ([
      "tier5-reverse",
      "tier3-hy2",
      "tier2-xhttp-tls",
      "tier1-reality",
      "tier4-tuic",
      "tier6-cdn",
    ] as BackboneTierId[]);
  const stabilityView = resolveBackboneStabilityView(state, configured, nowMs);

  return {
    active_tier: active,
    status,
    ongoing_outage: ongoing,
    last_probe_at: lastProbe?.ts ?? null,
    last_latency_ms:
      lastProbe?.latency_ms === undefined ? null : (lastProbe.latency_ms as number | null),
    uptime_24h_pct: uptimePct(events, window24, nowMs),
    uptime_7d_pct: uptimePct(events, window7, nowMs),
    outage_count_24h: outages24.length,
    downtime_seconds_24h: downtime24,
    outage_count_7d: outages7.length,
    downtime_seconds_7d: downtime7,
    recent_events: recent,
    dynamic_tier_rank: stabilityView.dynamicRank,
    tier_stability: stabilityView.tierStability,
    timeline_24h: computeBackboneTimeline24h(
      events,
      nowMs,
      ongoing && state.open_outage_started_at ? Date.parse(state.open_outage_started_at) : null,
    ),
  };
}

export function buildWatchdogAdrulesPayload(
  activeTier: string,
  doc: { tiers: string[]; forwardInboundTags?: string[] },
): { routing: { domainStrategy: string; rules: Record<string, unknown>[] } } {
  const forwardTags = doc.forwardInboundTags ?? [];
  const rules: Record<string, unknown>[] = [];
  const tierNums: Record<string, number> = {
    "tier1-reality": 1,
    "tier2-xhttp-tls": 2,
    "tier3-hy2": 3,
    "tier4-tuic": 4,
    "tier5-reverse": 5,
  };
  for (const tier of doc.tiers) {
    if (tier === "tier6-cdn") continue;
    const n = tierNums[tier];
    if (!n) continue;
    rules.push({
      type: "field",
      inboundTag: [`probe-tier${n}-in`],
      outboundTag: tier,
      ruleTag: `probe-tier${n}`,
    });
  }
  rules.push({
    type: "field",
    inboundTag: ["active-probe-in"],
    outboundTag: activeTier,
    ruleTag: "active-probe-route",
  });
  rules.push({
    type: "field",
    inboundTag: forwardTags.length > 0 ? forwardTags : ["fwd-subs"],
    outboundTag: activeTier,
    ruleTag: "active-backbone",
  });
  return { routing: { domainStrategy: "AsIs", rules } };
}