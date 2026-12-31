import type { RenderedUnifiedSubscription } from "../users/unifiedSubscription";
import { pickSubscriptionFormat } from "../relay/subscriptionUa";
import { subscriptionCacheHeaderVariantSuffix } from "./subscriptionCacheVariants";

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
    else out[key] = value;
  }
  return out;
}

export function resolveSubscriptionCacheVariantKeyFromRequest(input: {
  path: string;
  userAgent: string | null;
}): { formatKey: string; explicitSuffix: string | null } {
  const pathOnly = input.path.split("?")[0] ?? input.path;
  const m = pathOnly.match(/^\/sub\/[A-Za-z0-9_-]{16,64}(?:\/(json|singbox|hiddify|clash|raw|b64|links))?\/?$/);
  const explicitSuffix = m?.[1] ?? null;
  const formatKey =
    explicitSuffix === "raw"
      ? "raw"
      : pickSubscriptionFormat(input.userAgent, explicitSuffix);
  return { formatKey, explicitSuffix };
}

export function cacheVariantHeaderSuffixForRendered(
  rendered: RenderedUnifiedSubscription,
): string {
  const headers = buildLiveSubscriptionResponseHeaders(rendered);
  return subscriptionCacheHeaderVariantSuffix(headers);
}