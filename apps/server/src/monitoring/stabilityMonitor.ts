import type { Database } from "bun:sqlite";
import { getDiscordMonitoringSecrets } from "../db/discordMonitoring";
import type { Env } from "../env";
import {
  buildDegradedEmbed,
  buildDownEmbed,
  buildRecoveryEmbed,
  buildSummaryEmbed,
} from "./discordEmbeds";
import { pollDiscordCommands, type BotPollState } from "./discordBotPoll";
import { sendDiscordPayload, type FetchFn } from "./discordSender";
import { appendProbeHistory } from "./probeHistory";
import { listMonitoredTargets, type ProbeTarget } from "./probeTargets";
import { runTargetProbe, readRelayHealthDetail, type ProbeDeps } from "./lightProbe";
import { advanceProbeState, createProbeStateMachine, type ProbeStateMachine } from "./probeStateMachine";
import { computeLatencyStats, computeUptimePercent, pushSample } from "./stats";
import { targetKey, type ProbeSample, type TargetRuntimeStatus } from "./types";
import type { DiscordMonitoringConfigJson } from "./types";
import { isPrimaryPanel } from "../panel/controlPlaneDb";

type TargetMemory = {
  samples: ProbeSample[];
  sm: ProbeStateMachine;
  lastDegradeAlertAt: string | null;
};

export type StabilityMonitorOptions = {
  db: Database;
  env: Pick<Env, "databasePath" | "masterKey">;
  probeDeps?: ProbeDeps;
  fetchFn?: FetchFn;
  /** Test hook: run one tick synchronously without interval timer. */
  tickOnly?: boolean;
};

let monitorHandle: ReturnType<typeof setInterval> | null = null;
let lastTickAt: string | null = null;
const memory = new Map<string, TargetMemory>();
let botPollState: BotPollState = { lastSeenMessageId: null };
let lastSummaryAt: string | null = null;

function getMemory(key: string): TargetMemory {
  let m = memory.get(key);
  if (!m) {
    m = { samples: [], sm: createProbeStateMachine(), lastDegradeAlertAt: null };
    memory.set(key, m);
  }
  return m;
}

function shouldSendSummary(now: Date, config: DiscordMonitoringConfigJson): boolean {
  if (!config.events.scheduledSummary) return false;
  const summary = config.summary;
  if (summary.mode === "interval_hours") {
    if (!lastSummaryAt) return true;
    const last = Date.parse(lastSummaryAt);
    const elapsed = now.getTime() - last;
    return elapsed >= summary.intervalHours * 3600 * 1000;
  }
  if (lastSummaryAt) {
    const last = new Date(lastSummaryAt);
    if (
      last.getUTCDate() === now.getUTCDate() &&
      last.getUTCMonth() === now.getUTCMonth() &&
      last.getUTCFullYear() === now.getUTCFullYear()
    ) {
      return false;
    }
  }
  if (now.getUTCHours() < summary.hourUtc) return false;
  if (now.getUTCHours() === summary.hourUtc && now.getUTCMinutes() < summary.minuteUtc) return false;
  return true;
}

export function resetStabilityMonitorForTests(): void {
  memory.clear();
  botPollState = { lastSeenMessageId: null };
  lastSummaryAt = null;
  lastTickAt = null;
  if (monitorHandle) {
    clearInterval(monitorHandle);
    monitorHandle = null;
  }
}

export function getStabilityMonitorSnapshot(): { lastTickAt: string | null; targets: TargetRuntimeStatus[] } {
  const targets: TargetRuntimeStatus[] = [];
  for (const [key, mem] of memory) {
    const [kind, id] = key.split(":") as [TargetRuntimeStatus["target"]["kind"], string];
    const last = mem.samples[mem.samples.length - 1] ?? null;
    const { avg, p95 } = computeLatencyStats(mem.samples);
    const phase = mem.sm.phase;
    const alertState =
      phase === "down" || phase === "cooldown"
        ? phase === "cooldown"
          ? "cooldown"
          : "down"
        : last && !last.ok
          ? "degraded"
          : "healthy";
    targets.push({
      target: { kind, id },
      label: key,
      host: "",
      lastSample: last,
      consecutiveFailures: mem.sm.consecutiveFailures,
      uptimePercent: computeUptimePercent(mem.samples),
      avgLatencyMs: avg,
      p95LatencyMs: p95,
      dropCount: mem.sm.dropCount,
      lastOutageDurationMs: mem.sm.lastOutageDurationMs,
      alertState,
    });
  }
  return { lastTickAt, targets };
}

function enrichTargetsFromDb(db: Database, statuses: TargetRuntimeStatus[]): TargetRuntimeStatus[] {
  const listed = listMonitoredTargets(db);
  const byKey = new Map(listed.map((t) => [targetKey(t), t]));
  return statuses.map((s) => {
    const meta = byKey.get(targetKey(s.target));
    return meta ? { ...s, label: meta.label, host: meta.host } : s;
  });
}

export async function runMonitoringTick(opts: StabilityMonitorOptions): Promise<void> {
  const { db, env } = opts;
  if (!isPrimaryPanel(db)) return;
  const fetchFn = opts.fetchFn ?? fetch;
  const { row, secrets } = await getDiscordMonitoringSecrets(db, env.masterKey);
  if (!row || row.enabled !== 1) return;

  const config = JSON.parse(row.config_json) as DiscordMonitoringConfigJson;
  const delivery = {
    webhookUrl: secrets.webhookUrl,
    botToken: secrets.botToken,
    channelId: row.channel_id,
  };

  const targets = listMonitoredTargets(db);
  const runtimeStatuses: TargetRuntimeStatus[] = [];

  for (const target of targets) {
    const key = targetKey(target);
    const mem = getMemory(key);
    let sample = await runTargetProbe(target, opts.probeDeps);

    if (
      (target.kind === "relay_entry" || target.kind === "relay_exit") &&
      sample.ok &&
      config.events.backboneDegradation
    ) {
      const detail = readRelayHealthDetail(db, Number(target.id));
      if (detail) {
        sample = { ...sample, ok: false, detail };
      }
    }

    mem.samples = pushSample(mem.samples, sample);
    void appendProbeHistory(env.databasePath, { target, sample });

    const transition = advanceProbeState(mem.sm, {
      ok: sample.ok,
      at: sample.at,
      alertThreshold: row.alert_threshold,
      cooldownMs: row.alert_cooldown_sec * 1000,
    });
    mem.sm = transition.state;

    if (config.events.serverDownRecovery && transition.shouldAlertDown) {
      await sendDiscordPayload(
        delivery,
        buildDownEmbed({
          label: target.label,
          host: target.host,
          detail: sample.detail,
          consecutiveFailures: mem.sm.consecutiveFailures,
        }),
        fetchFn,
      );
    }
    if (config.events.serverDownRecovery && transition.shouldAlertRecovery) {
      await sendDiscordPayload(
        delivery,
        buildRecoveryEmbed({
          label: target.label,
          host: target.host,
          outageDurationMs: transition.outageDurationMs,
        }),
        fetchFn,
      );
    }

    const { p95 } = computeLatencyStats(mem.samples);
    if (
      config.events.backboneDegradation &&
      sample.ok &&
      p95 != null &&
      p95 >= config.latencyDegradeMs
    ) {
      const last = mem.lastDegradeAlertAt ? Date.parse(mem.lastDegradeAlertAt) : 0;
      const now = Date.parse(sample.at);
      if (now - last >= row.alert_cooldown_sec * 1000) {
        mem.lastDegradeAlertAt = sample.at;
        await sendDiscordPayload(
          delivery,
          buildDegradedEmbed({ label: target.label, latencyMs: p95, thresholdMs: config.latencyDegradeMs }),
          fetchFn,
        );
      }
    }

    const { avg, p95: p95b } = computeLatencyStats(mem.samples);
    runtimeStatuses.push({
      target,
      label: target.label,
      host: target.host,
      lastSample: sample,
      consecutiveFailures: mem.sm.consecutiveFailures,
      uptimePercent: computeUptimePercent(mem.samples),
      avgLatencyMs: avg,
      p95LatencyMs: p95b,
      dropCount: mem.sm.dropCount,
      lastOutageDurationMs: mem.sm.lastOutageDurationMs,
      alertState: sample.ok ? "healthy" : mem.sm.phase === "down" ? "down" : "degraded",
    });
  }

  const now = new Date();
  if (shouldSendSummary(now, config)) {
    lastSummaryAt = now.toISOString();
    await sendDiscordPayload(
      delivery,
      buildSummaryEmbed({
        lines: runtimeStatuses.map((t) => ({
          label: t.label,
          uptime: t.uptimePercent,
          avg: t.avgLatencyMs,
          p95: t.p95LatencyMs,
          drops: t.dropCount,
        })),
      }),
      fetchFn,
    );
  }

  if (secrets.botToken && row.channel_id.trim()) {
    botPollState = await pollDiscordCommands({
      channelId: row.channel_id,
      botToken: secrets.botToken,
      targets: runtimeStatuses,
      state: botPollState,
      fetchFn,
    });
  }

  lastTickAt = now.toISOString();
}

export async function startStabilityMonitor(opts: StabilityMonitorOptions): Promise<void> {
  if (opts.tickOnly) return;
  if (process.env.VPN_MANAGER_MONITORING_DISABLED === "1") return;
  if (monitorHandle) return;

  const { row } = await getDiscordMonitoringSecrets(opts.db, opts.env.masterKey);
  const sec = row?.probe_interval_sec ?? 20;
  const intervalMs = sec * 1000;
  void runMonitoringTick(opts);
  monitorHandle = setInterval(() => {
    void runMonitoringTick(opts);
  }, intervalMs);
}

export async function buildLiveMonitoringStatus(
  db: Database,
): Promise<{ lastTickAt: string | null; targets: TargetRuntimeStatus[] }> {
  const snap = getStabilityMonitorSnapshot();
  const listed = listMonitoredTargets(db);
  const statuses: TargetRuntimeStatus[] = listed.map((t) => {
    const key = targetKey(t);
    const mem = memory.get(key);
    const samples = mem?.samples ?? [];
    const last = samples[samples.length - 1] ?? null;
    const { avg, p95 } = computeLatencyStats(samples);
    const sm = mem?.sm ?? createProbeStateMachine();
    return {
      target: t,
      label: t.label,
      host: t.host,
      lastSample: last,
      consecutiveFailures: sm.consecutiveFailures,
      uptimePercent: computeUptimePercent(samples),
      avgLatencyMs: avg,
      p95LatencyMs: p95,
      dropCount: sm.dropCount,
      lastOutageDurationMs: sm.lastOutageDurationMs,
      alertState: last ? (last.ok ? "healthy" : "degraded") : "healthy",
    };
  });
  if (statuses.length) {
    return { lastTickAt: snap.lastTickAt, targets: statuses };
  }
  return { lastTickAt: snap.lastTickAt, targets: enrichTargetsFromDb(db, snap.targets) };
}

export async function sendMonitoringSummaryNow(opts: StabilityMonitorOptions): Promise<void> {
  const { db, env } = opts;
  const fetchFn = opts.fetchFn ?? fetch;
  const { row, secrets } = await getDiscordMonitoringSecrets(db, env.masterKey);
  if (!row) throw new Error("Monitoring not configured");
  const delivery = {
    webhookUrl: secrets.webhookUrl,
    botToken: secrets.botToken,
    channelId: row.channel_id,
  };
  const { targets } = await buildLiveMonitoringStatus(db);
  await sendDiscordPayload(
    delivery,
    buildSummaryEmbed({
      lines: targets.map((t) => ({
        label: t.label,
        uptime: t.uptimePercent,
        avg: t.avgLatencyMs,
        p95: t.p95LatencyMs,
        drops: t.dropCount,
      })),
    }),
    fetchFn,
  );
  lastSummaryAt = new Date().toISOString();
}