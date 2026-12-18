export const DISCORD_COLOR_GREEN = 0x22c55e;
export const DISCORD_COLOR_YELLOW = 0xeab308;
export const DISCORD_COLOR_RED = 0xef4444;

export type DiscordEmbed = {
  title: string;
  description?: string;
  color: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  timestamp?: string;
};

export type DiscordPayload = {
  content?: string;
  embeds: DiscordEmbed[];
};

export function buildTestEmbed(): DiscordPayload {
  return {
    embeds: [
      {
        title: "VPN Manager — test notification",
        description: "Discord monitoring is configured correctly.",
        color: DISCORD_COLOR_GREEN,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function buildDownEmbed(input: {
  label: string;
  host: string;
  detail: string | null;
  consecutiveFailures: number;
}): DiscordPayload {
  return {
    embeds: [
      {
        title: `Server down: ${input.label}`,
        description: input.detail ?? "Probe failed.",
        color: DISCORD_COLOR_RED,
        fields: [
          { name: "Host", value: input.host, inline: true },
          { name: "Failures", value: String(input.consecutiveFailures), inline: true },
        ],
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function buildRecoveryEmbed(input: {
  label: string;
  host: string;
  outageDurationMs: number | null;
}): DiscordPayload {
  const duration =
    input.outageDurationMs != null
      ? formatDuration(input.outageDurationMs)
      : "unknown";
  return {
    embeds: [
      {
        title: `Recovered: ${input.label}`,
        description: `Outage duration: **${duration}**`,
        color: DISCORD_COLOR_GREEN,
        fields: [{ name: "Host", value: input.host, inline: true }],
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function buildDegradedEmbed(input: {
  label: string;
  latencyMs: number;
  thresholdMs: number;
}): DiscordPayload {
  return {
    embeds: [
      {
        title: `Degraded latency: ${input.label}`,
        description: `p95 latency ${input.latencyMs} ms (threshold ${input.thresholdMs} ms)`,
        color: DISCORD_COLOR_YELLOW,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function buildSummaryEmbed(input: {
  lines: { label: string; uptime: number; avg: number | null; p95: number | null; drops: number }[];
}): DiscordPayload {
  const fields = input.lines.slice(0, 25).map((l) => ({
    name: l.label,
    value: `uptime ${l.uptime}% · drops ${l.drops} · avg ${l.avg ?? "—"} ms · p95 ${l.p95 ?? "—"} ms`,
    inline: false,
  }));
  return {
    embeds: [
      {
        title: "VPN Manager — stability summary",
        color: DISCORD_COLOR_GREEN,
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function buildCommandReply(content: string): DiscordPayload {
  return { content, embeds: [] };
}

function formatDuration(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const h = Math.floor(min / 60);
  return `${h}h ${min % 60}m`;
}