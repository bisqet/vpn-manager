function hostSkipsGeoLookup(host: string): boolean {
  const bare = host.trim().replace(/^\[/, "").replace(/\]$/, "").split("%")[0]!;
  if (!bare) return true;
  const lower = bare.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (bare.includes(":")) {
    return bare === "::1" || bare.startsWith("fe80:") || bare.startsWith("fc") || bare.startsWith("fd");
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 198 && b === 51) {
    const c = Number(m[3]);
    return c >= 100 && c <= 103;
  }
  if (a === 203 && b === 0) {
    const c = Number(m[3]);
    return c === 113;
  }
  if (a === 198 && b >= 18 && b <= 19) return true;
  if (a >= 224) return true;
  return false;
}

/** Best-effort public GeoIP lookup (no API key). Returns ISO country code or null. */
export async function lookupCountryCodeForHost(host: string): Promise<string | null> {
  const trimmed = host.trim();
  if (!trimmed) return null;
  // Strip bracketed IPv6
  const bare = trimmed.replace(/^\[/, "").replace(/\]$/, "").split("%")[0]!;
  if (hostSkipsGeoLookup(bare)) return null;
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