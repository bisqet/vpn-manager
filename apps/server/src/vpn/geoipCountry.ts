/** Best-effort public GeoIP lookup (no API key). Returns ISO country code or null. */
export async function lookupCountryCodeForHost(host: string): Promise<string | null> {
  const trimmed = host.trim();
  if (!trimmed) return null;
  // Strip bracketed IPv6
  const bare = trimmed.replace(/^\[/, "").replace(/\]$/, "").split("%")[0]!;
  const url = `http://ip-api.com/json/${encodeURIComponent(bare)}?fields=status,countryCode`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(6_000),
      headers: { "User-Agent": "vpn-manager/1.0" },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { status?: string; countryCode?: string };
    if (body.status !== "success" || !body.countryCode) return null;
    return body.countryCode.trim().toUpperCase();
  } catch {
    return null;
  }
}