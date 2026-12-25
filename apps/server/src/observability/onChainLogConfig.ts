/**
 * Embed stdout access/error logging for on-chain observability (journald only, no extra files).
 */

export function mergeXrayOnChainObservabilityLog(xray: Record<string, unknown>): Record<string, unknown> {
  const next = { ...xray };
  const existing =
    next.log && typeof next.log === "object" && !Array.isArray(next.log)
      ? { ...(next.log as Record<string, unknown>) }
      : {};
  next.log = {
    ...existing,
    access: "/dev/stdout",
    error: "/dev/stdout",
    loglevel: typeof existing.loglevel === "string" ? existing.loglevel : "warning",
    dnsLog: false,
  };
  return next;
}

export function mergeSingboxOnChainObservabilityLog(doc: Record<string, unknown>): Record<string, unknown> {
  const next = { ...doc };
  const existing =
    next.log && typeof next.log === "object" && !Array.isArray(next.log)
      ? { ...(next.log as Record<string, unknown>) }
      : {};
  next.log = {
    ...existing,
    level: typeof existing.level === "string" ? existing.level : "warn",
    timestamp: true,
  };
  return next;
}