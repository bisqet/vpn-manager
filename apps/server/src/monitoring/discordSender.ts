import type { DiscordPayload } from "./discordEmbeds";

export type DiscordDeliveryConfig = {
  webhookUrl: string | null;
  botToken: string | null;
  channelId: string;
};

export type FetchFn = typeof fetch;

export async function sendDiscordPayload(
  cfg: DiscordDeliveryConfig,
  payload: DiscordPayload,
  fetchFn: FetchFn = fetch,
): Promise<{ ok: boolean; detail: string }> {
  if (cfg.webhookUrl?.trim()) {
    const res = await fetchFn(cfg.webhookUrl.trim(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { ok: false, detail: `Webhook HTTP ${res.status}` };
    }
    return { ok: true, detail: "webhook" };
  }

  const token = cfg.botToken?.trim();
  const channelId = cfg.channelId.trim();
  if (token && channelId) {
    const res = await fetchFn(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bot ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { ok: false, detail: `Bot API HTTP ${res.status}` };
    }
    return { ok: true, detail: "bot" };
  }

  return { ok: false, detail: "No webhook URL or bot token + channel configured" };
}