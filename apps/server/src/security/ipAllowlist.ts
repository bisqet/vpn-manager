import type { MiddlewareHandler } from "hono";
import { getClientIp, type TrustProxyMode } from "./clientIp";
import { silentNotFound } from "./silentNotFound";

export function parseIpAllowlistCsv(csv: string | null | undefined): string[] {
  if (!csv) return [];
  return csv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function matchIpv4Cidr(ip: string, cidr: string): boolean {
  const [net, bitsStr] = cidr.split("/");
  if (!net || bitsStr === undefined) return false;
  const bits = Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(net);
  if (ipInt === null || netInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

export function ipMatchesAllowlist(ip: string, entries: readonly string[]): boolean {
  if (entries.length === 0) return true;
  for (const entry of entries) {
    if (entry.includes("/")) {
      if (matchIpv4Cidr(ip, entry)) return true;
      continue;
    }
    if (ip === entry) return true;
  }
  return false;
}

export function ipAllowlistMiddleware(
  allowlist: readonly string[],
  trustProxy: TrustProxyMode,
): MiddlewareHandler {
  return async (c, next) => {
    if (allowlist.length === 0) {
      await next();
      return;
    }
    const ip = getClientIp(c.req.raw.headers, trustProxy);
    if (!ipMatchesAllowlist(ip, allowlist)) {
      return silentNotFound();
    }
    await next();
  };
}