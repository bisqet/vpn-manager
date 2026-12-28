import type { CdnFallbackEndpoint } from "./schema";

export function cdnProviderDisplayLabel(provider: CdnFallbackEndpoint["provider"] | string): string {
  switch (provider) {
    case "yandex-cdn":
      return "Yandex Cloud CDN";
    case "vk-cdn":
      return "VK Cloud CDN";
    default:
      return "Other CDN";
  }
}