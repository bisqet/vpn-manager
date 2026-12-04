export function buildRelaySubscriptionUrl(
  entryHost: string,
  httpsPort: number,
  token: string,
): string {
  const host = entryHost.includes(":") ? `[${entryHost}]` : entryHost;
  const base = `https://${host}:${httpsPort}`;
  return `${base.replace(/\/$/, "")}/sub/${token}`;
}