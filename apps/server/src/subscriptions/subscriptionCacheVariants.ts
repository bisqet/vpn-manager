import type { SubscriptionFormat } from "../relay/subscriptionUa";

/**
 * Pre-rendered cache variants: separate Throne and non-Throne profiles per format.
 * The fallback server picks `.throne` suffix only when UA matches `^throne/\\d` (never mixes).
 */
export type SubscriptionCacheVariantSpec = {
  variantKey: string;
  userAgent: string;
  formatParam?: string;
};

export const SUBSCRIPTION_CACHE_VARIANT_MATRIX: SubscriptionCacheVariantSpec[] = [
  { variantKey: "b64", userAgent: "Nekoray/1.0" },
  { variantKey: "json", userAgent: "v2rayN/6.42" },
  { variantKey: "singbox", userAgent: "SFI/1.0 sing-box" },
  { variantKey: "hiddify", userAgent: "HiddifyNext/1.0" },
  { variantKey: "clash", userAgent: "clash-verge/v2" },
  { variantKey: "raw", userAgent: "curl/8.0", formatParam: "raw" },
  { variantKey: "raw.throne", userAgent: "Throne/1.4.1", formatParam: "raw" },
  { variantKey: "throne-routing", userAgent: "curl/8.0", formatParam: "throne-routing" },
  { variantKey: "b64.throne", userAgent: "Throne/1.4.1" },
  { variantKey: "json.throne", userAgent: "Throne/1.4.1", formatParam: "json" },
  { variantKey: "singbox.throne", userAgent: "Throne/1.4.1", formatParam: "singbox" },
  { variantKey: "hiddify.throne", userAgent: "Throne/1.4.1", formatParam: "hiddify" },
  { variantKey: "clash.throne", userAgent: "Throne/1.4.1", formatParam: "clash" },
  { variantKey: "throne-routing.throne", userAgent: "Throne/1.4.1", formatParam: "throne-routing" },
];

export function bodyFilenameForUnifiedFormat(
  format: SubscriptionFormat | "raw" | "throne-routing",
): string {
  switch (format) {
    case "b64":
      return "sub.txt";
    case "json":
      return "xray.json";
    case "throne-routing":
      return "throne-routing.json";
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