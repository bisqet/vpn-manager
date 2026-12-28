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
  /** Legacy healthcheck delay sidecar (disabled by default). */
  hcDelayEnabled: z.boolean().default(false),
  healthcheckDelayMs: z.number().int().positive().default(450),
  originLockdown: z.enum(CDN_ORIGIN_LOCKDOWN).default("prep"),
  xrayCdnListenHost: z.string().default("127.0.0.1"),
  xrayCdnListenPort: z.number().int().positive().default(20443),
  cdnHcDelayListenHost: z.string().default("127.0.0.1"),
  cdnHcDelayListenPort: z.number().int().positive().default(1089),
  /** Monthly traffic quota guard (nftables counters + systemd timer). */
  quotaGuardEnabled: z.boolean().default(true),
  monthlyQuotaGb: z.number().positive().default(1000),
  quotaGuardInterval: z.string().min(1).default("1h"),
  quotaGuardPort: z.number().int().min(1).max(65535).default(443),
  /** Non-colliding / shared-host adoption options. */
  serviceName: z.string().regex(/^[a-zA-Z0-9_-]+$/).default("xray-cdn"),
  nginxConfName: z.string().regex(/^[a-zA-Z0-9_.-]+$/).default("vpn-manager-cdn-origin.conf"),
  skipNginxOrigin: z.boolean().default(false),
  skipXrayService: z.boolean().default(false),
  /** When true, probe/quota paths are per-service (second+ CDN pair on an exit). */
  scopedHostFiles: z.boolean().optional(),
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

/** Persisted configs may use legacy `cdnDeliveryDomain`; prefer canonical `deliveryDomain`. */
export function cdnDeliveryDomainResolved(
  cf: CdnFallbackEndpoint & { cdnDeliveryDomain?: string },
): string | undefined {
  const domain = cf.deliveryDomain?.trim() || cf.cdnDeliveryDomain?.trim();
  return domain || undefined;
}

export function activeCdnFallback(config: {
  cdnFallback?: (CdnFallbackEndpoint & { cdnDeliveryDomain?: string }) | null;
}): CdnFallbackEndpoint | null {
  const cf = config.cdnFallback;
  if (!cf?.enabled) return null;
  const domain = cdnDeliveryDomainResolved(cf);
  if (!domain) return null;
  return { ...cdnFallbackEndpointSchema.parse(cf), deliveryDomain: domain };
}