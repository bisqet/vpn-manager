import type { RenderedUnifiedSubscription } from "../users/unifiedSubscription";
import { resolveUnifiedFormat } from "../users/unifiedSubscription";

/** Headers the public `/sub/:token` route returns (case as sent on the wire). */
export function buildLiveSubscriptionResponseHeaders(
  rendered: RenderedUnifiedSubscription,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": rendered.contentType,
    Vary: "User-Agent",
    "Cache-Control": "no-store",
    ...normalizeSubscriptionMetadataHeaders(rendered.headers),
  };
  return headers;
}

function normalizeSubscriptionMetadataHeaders(
  src: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(src)) {
    if (key.toLowerCase() === "content-type") continue;
    const lower = key.toLowerCase();
    if (lower === "profile-title") out["Profile-Title"] = value;
    else if (lower === "subscription-userinfo") out["Subscription-Userinfo"] = value;
    else if (lower === "profile-update-interval") out["Profile-Update-Interval"] = value;
    else if (lower === "routing") out["routing"] = value;
    else out[key] = value;
  }
  return out;
}

export function resolveSubscriptionCacheVariantKeyFromRequest(input: {
  path: string;
  userAgent: string | null;
  formatQuery?: string | null;
}): string {
  const pathOnly = input.path.split("?")[0] ?? input.path;
  const explicitPath = pathOnly.match(
    /^\/sub\/[A-Za-z0-9_-]{16,64}(?:\/(json|singbox|hiddify|clash|raw|b64|links|throne-routing))?\/?$/,
  )?.[1];
  const formatParam = input.formatQuery ?? explicitPath ?? null;
  const throne = /^throne\/\d/i.test(input.userAgent ?? "");
  const format = resolveUnifiedFormat(input.userAgent, formatParam);
  const base =
    format === "throne-routing" ? "throne-routing" : format === "raw" ? "raw" : format;
  return throne ? `${base}.throne` : base;
}