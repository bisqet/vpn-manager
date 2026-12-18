export type TrustProxyMode = boolean;

export function parseTrustProxy(): boolean {
  const v = process.env.TRUST_PROXY?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** Best-effort client IP; only trusts forwarded headers when `trustProxy` is true. */
export function getClientIp(
  headers: Headers,
  trustProxy: TrustProxyMode,
  fallbackHost?: string,
): string {
  if (trustProxy) {
    const xff = headers.get("x-forwarded-for");
    if (xff) {
      const first = xff.split(",")[0]?.trim();
      if (first) return first;
    }
    const xri = headers.get("x-real-ip")?.trim();
    if (xri) return xri;
  }
  if (fallbackHost) {
    const host = fallbackHost.trim();
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      if (end > 0) return host.slice(1, end);
    }
    const colon = host.lastIndexOf(":");
    if (colon > 0 && host.includes(".") && host.indexOf(":") === colon) {
      return host.slice(0, colon);
    }
    return host;
  }
  return "0.0.0.0";
}