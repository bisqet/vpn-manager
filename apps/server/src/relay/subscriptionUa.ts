/**
 * User-Agent → subscription format (reference ru-entry server.py).
 * First match wins; default b64 (Throne/Hiddify/NekoBox family).
 */

export type SubscriptionFormat = "b64" | "json" | "singbox" | "hiddify" | "clash";

type UaRule = { format: SubscriptionFormat; pattern: RegExp };

const UA_RULES: UaRule[] = [
  // HiddifyNext UA contains "like ClashMeta v2ray sing-box"; match hiddify first so it receives
  // hiddify.json (sing-box + Hiddify XHTTP CDN outbound) before singbox/clash.
  { format: "hiddify", pattern: /hiddify/i },
  { format: "b64", pattern: /throne|nekoray|nekobox|karing|husi|exclave/i },
  { format: "singbox", pattern: /^(SFA|SFI|SFM|SFT)\/|sing-box|singbox/i },
  { format: "clash", pattern: /clash|mihomo|stash|flclash|meta\/|koala/i },
  { format: "json", pattern: /happ|v2rayng|v2rayn|v2raytun|incy/i },
];

/** Throne 1.4.1+ subscription routing header (narrow match; not NekoRay/NekoBox). */
export function isThroneUserAgent(userAgent: string | null | undefined): boolean {
  return /^throne\/\d/i.test(userAgent ?? "");
}

export function pickSubscriptionFormat(
  userAgent: string | null | undefined,
  explicitSuffix?: string | null,
): SubscriptionFormat {
  if (explicitSuffix) {
    switch (explicitSuffix) {
      case "json":
      case "singbox":
      case "hiddify":
      case "clash":
      case "b64":
      case "links":
      case "raw":
        return explicitSuffix === "json" || explicitSuffix === "singbox" || explicitSuffix === "hiddify" || explicitSuffix === "clash"
          ? explicitSuffix
          : "b64";
      default:
        break;
    }
  }
  const ua = userAgent ?? "";
  for (const rule of UA_RULES) {
    if (rule.pattern.test(ua)) {
      return rule.format;
    }
  }
  return "b64";
}

export const SUBSCRIPTION_FORMAT_FILES: Record<
  SubscriptionFormat,
  { filename: string; contentType: string }
> = {
  b64: { filename: "sub.txt", contentType: "text/plain; charset=utf-8" },
  json: { filename: "xray.json", contentType: "application/json" },
  singbox: { filename: "singbox.json", contentType: "application/json" },
  hiddify: { filename: "hiddify.json", contentType: "application/json" },
  clash: { filename: "clash.yaml", contentType: "text/yaml; charset=utf-8" },
};