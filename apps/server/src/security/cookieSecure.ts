import type { Context } from "hono";

export function resolveCookieSecure(
  c: Context,
  options: {
    isProduction: boolean;
    trustProxy: boolean;
    forceSecure?: boolean;
  },
): boolean {
  if (options.forceSecure) return true;
  if (process.env.VPN_MANAGER_COOKIE_SECURE === "1") return true;
  if (options.isProduction) return true;
  if (options.trustProxy && c.req.header("x-forwarded-proto")?.toLowerCase() === "https") {
    return true;
  }
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}