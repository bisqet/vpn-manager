import type { SubscriptionFormat } from "../relay/subscriptionUa";

/** Cache variant keys: UA-selected format plus explicit suffix-style formats. */
export type SubscriptionCacheVariantSpec = {
  /** Directory name under `<token>/variants/`. */
  key: string;
  userAgent?: string;
  formatParam?: string;
};

export const SUBSCRIPTION_CACHE_UA_VARIANTS: SubscriptionCacheVariantSpec[] = [
  { key: "b64", userAgent: "Throne/1.0" },
  { key: "json", userAgent: "v2rayN/6.42" },
  { key: "singbox", userAgent: "SFI/1.0 sing-box" },
  { key: "hiddify", userAgent: "HiddifyNext/1.0" },
  { key: "clash", userAgent: "clash-verge/v2" },
  { key: "raw", formatParam: "raw" },
];

export const SUBSCRIPTION_CACHE_STANDARD_HEADER_KEYS = new Set([
  "content-type",
  "cache-control",
  "vary",
  "profile-title",
  "subscription-userinfo",
  "profile-update-interval",
  "content-disposition",
  "x-sub-format",
]);

/**
 * When another client-specific response header appears (e.g. Throne `routing`), suffix the variant
 * directory so cached responses keep header parity with the live route.
 */
export function subscriptionCacheHeaderVariantSuffix(headers: Record<string, string>): string {
  const extras = Object.keys(headers)
    .filter((k) => !SUBSCRIPTION_CACHE_STANDARD_HEADER_KEYS.has(k.toLowerCase()))
    .map((k) => k.toLowerCase())
    .sort();
  if (extras.length === 0) return "";
  return extras.join("+");
}

export function subscriptionCacheVariantDirectory(formatKey: string, headerSuffix: string): string {
  const base = formatKey.trim() || "b64";
  return headerSuffix ? `${base}__${headerSuffix}` : base;
}

export function bodyFilenameForUnifiedFormat(
  format: SubscriptionFormat | "raw",
): string {
  switch (format) {
    case "b64":
      return "sub.txt";
    case "json":
      return "xray.json";
    case "singbox":
      return "singbox.json";
    case "hiddify":
      return "hiddify.json";
    case "clash":
      return "clash.yaml";
    case "raw":
      return "raw.txt";
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}