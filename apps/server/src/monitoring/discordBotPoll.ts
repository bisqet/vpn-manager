import type { TargetRuntimeStatus } from "./types";
import { buildCommandReply } from "./discordEmbeds";
import { sendDiscordPayload, type FetchFn } from "./discordSender";

export type DiscordMessage = { id: string; content: string; author: { bot?: boolean; id: string } };

export async function fetchRecentChannelMessages(
  channelId: string,
  botToken: string,
  fetchFn: FetchFn,
  limit = 5,
): Promise<DiscordMessage[]> {
  const res = await fetchFn(`https://discord.com/api/v10/channels/${channelId}/messages?limit=${limit}`, {
    headers: { Authorization: `Bot ${botToken.trim()}` },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as DiscordMessage[];
  return Array.isArray(data) ? data : [];
}

export function formatStatusReply(targets: TargetRuntimeStatus[]): string {
  const lines = targets.slice(0, 40).map((t) => {
    const s = t.lastSample;
    const status = s?.ok ? "OK" : "FAIL";
    const lat = s?.latencyMs != null ? `${s.latencyMs}ms` : "—";
    return `**${t.label}**: ${status} (${lat})`;
  });
  return lines.length ? lines.join("\n") : "No monitored targets.";
}

export function formatServersReply(targets: TargetRuntimeStatus[]): string {
  return targets
    .slice(0, 40)
    .map((t) => `• ${t.label} — \`${t.host}\` (uptime ${t.uptimePercent}%)`)
    .join("\n");
}

export function formatDropsReply(targets: TargetRuntimeStatus[]): string {
  const withDrops = targets.filter((t) => t.dropCount > 0);
  if (!withDrops.length) return "No recorded drops in the current window.";
  return withDrops
    .map((t) => `**${t.label}**: ${t.dropCount} drop(s), last ${t.lastOutageDurationMs ?? "—"} ms`)
  .join("\n");
}

export type BotPollState = {
  lastSeenMessageId: string | null;
};

export async function pollDiscordCommands(opts: {
  channelId: string;
  botToken: string;
  targets: TargetRuntimeStatus[];
  state: BotPollState;
  fetchFn?: FetchFn;
}): Promise<BotPollState> {
  const fetchFn = opts.fetchFn ?? fetch;
  const messages = await fetchRecentChannelMessages(opts.channelId, opts.botToken, fetchFn, 10);
  if (!messages.length) return opts.state;

  const newest = messages[0]!;
  let lastSeen = opts.state.lastSeenMessageId;
  if (!lastSeen) {
    return { lastSeenMessageId: newest.id };
  }

  const pending = messages
    .filter((m) => !m.author.bot && BigInt(m.id) > BigInt(lastSeen))
    .reverse();

  for (const msg of pending) {
    const text = msg.content.trim();
    if (!text.startsWith("/")) continue;
    const cmd = text.split(/\s+/)[0]!.toLowerCase();
    let reply = "";
    if (cmd === "/status") reply = formatStatusReply(opts.targets);
    else if (cmd === "/servers") reply = formatServersReply(opts.targets);
    else if (cmd === "/drops") reply = formatDropsReply(opts.targets);
    else continue;

    await sendDiscordPayload(
      { webhookUrl: null, botToken: opts.botToken, channelId: opts.channelId },
      buildCommandReply(reply.slice(0, 1900)),
      fetchFn,
    );
    lastSeen = msg.id;
  }

  return { lastSeenMessageId: newest.id };
}