import { z } from "zod";

export const CDN_PROVIDER_PRESETS = ["yandex-cdn", "vk-cdn", "custom"] as const;
export const CDN_ORIGIN_LOCKDOWN = ["prep", "enforced"] as const;

export const cdnFallbackEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(CDN_PROVIDER_PRESETS).default("custom"),
  deliveryDomain: z.string().min(1).optional(),
  /** CDN console CNAME target hint (operator fills in DNS). */
  cdnCnameTarget: z.string().optional(),
  xhttpPath: z.string().default("/assets/v2/feed"),
  uplinkHTTPMethod: z.enum(["GET", "POST"]).default("GET"),
  uplinkDataPlacement: z.enum(["header", "body"]).default("header"),
  scMaxEachPostBytes: z.number().int().positive().default(2048),
  scMinPostsIntervalMs: z.number().int().nonnegative().default(30),
  vlessencEnabled: z.boolean().default(true),
  healthcheckDelayMs: z.number().int().positive().default(450),
  originLockdown: z.enum(CDN_ORIGIN_LOCKDOWN).default("prep"),
  xrayCdnListenHost: z.string().default("127.0.0.1"),
  xrayCdnListenPort: z.number().int().positive().default(20443),
  cdnHcDelayListenHost: z.string().default("127.0.0.1"),
  cdnHcDelayListenPort: z.number().int().positive().default(1089),
});

export type CdnFallbackEndpoint = z.infer<typeof cdnFallbackEndpointSchema>;

export const CDN_HEALTHCHECK_PROBE_DOMAINS = [
  "connectivitycheck.gstatic.com",
  "cp.cloudflare.com",
  "www.gstatic.com",
  "clients3.google.com",
  "captive.apple.com",
  "detectportal.firefox.com",
] as const;

export function activeCdnFallback(config: { cdnFallback?: CdnFallbackEndpoint | null }): CdnFallbackEndpoint | null {
  const cf = config.cdnFallback;
  if (!cf?.enabled) return null;
  const domain = cf.deliveryDomain?.trim();
  if (!domain) return null;
  return { ...cdnFallbackEndpointSchema.parse(cf), deliveryDomain: domain };
}