const MASK = "••••••••";

export function maskWebhookUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return `${u.origin}/webhooks/${MASK}/${MASK}`;
    }
    return `${u.origin}/${MASK}`;
  } catch {
    return MASK;
  }
}

export function maskBotToken(_token: string): string {
  return MASK;
}

export function maskChannelId(id: string): string {
  const t = id.trim();
  if (t.length <= 4) return MASK;
  return `${MASK}${t.slice(-4)}`;
}