import { z } from "zod";
import {
  CDN_ORIGIN_LOCKDOWN,
  CDN_PROVIDER_PRESETS,
  cdnFallbackEndpointSchema,
} from "../relay/cdnFallback/schema";

export const CDN_ENDPOINT_ROLES = ["client-bypass", "backbone-tier6", "mgmt-tunnel"] as const;
export type CdnEndpointRole = (typeof CDN_ENDPOINT_ROLES)[number];

export const cdnEndpointRolesSchema = z
  .array(z.enum(CDN_ENDPOINT_ROLES))
  .min(1)
  .default(["client-bypass", "backbone-tier6"]);

export const cdnEndpointCreateSchema = z.object({
  label: z.string().min(1).max(120),
  provider: z.enum(CDN_PROVIDER_PRESETS),
  originProfileId: z.number().int().positive(),
  deliveryDomain: z.string().min(1).max(253),
  cdnCnameTarget: z.string().max(253).optional(),
  xhttpPath: z.string().min(1).optional(),
  vlessencEnabled: z.boolean().optional(),
  originLockdown: z.enum(CDN_ORIGIN_LOCKDOWN).optional(),
  quotaGuardEnabled: z.boolean().optional(),
  monthlyQuotaGb: z.number().positive().optional(),
  roles: cdnEndpointRolesSchema.optional(),
  notes: z.string().max(4000).optional().nullable(),
});

export const cdnEndpointPatchSchema = cdnEndpointCreateSchema
  .partial()
  .omit({ originProfileId: true });

export type CdnEndpointRow = {
  id: number;
  label: string;
  provider: string;
  origin_profile_id: number;
  delivery_domain: string;
  cdn_cname_target: string | null;
  xhttp_path: string;
  vlessenc_enabled: number;
  vlessenc_server_decryption: string;
  vlessenc_client_encryption: string;
  origin_lockdown: string;
  quota_guard_enabled: number;
  monthly_quota_gb: number;
  listen_port: number;
  service_name: string;
  nginx_conf_name: string;
  roles_json: string;
  edge_token_hex: string;
  notes: string | null;
  last_test_json: string | null;
  created_at: string;
  updated_at: string;
};

export function defaultXhttpPathForEndpoint(id: number): string {
  return `/assets/v2/feed-e${id}`;
}

export function serviceNameForEndpoint(id: number): string {
  return `xray-cdn-e${id}`;
}

export function nginxConfNameForEndpoint(id: number): string {
  return `vpn-manager-cdn-e${id}.conf`;
}

export function nginxSnippetPathForEndpoint(id: number): string {
  return `/etc/nginx/snippets/vpn-manager-cdn-e${id}.conf`;
}

export function portPurposeForEndpoint(id: number): string {
  return `cdn_endpoint_e${id}`;
}

export function rowToCdnFallbackShape(row: CdnEndpointRow): z.infer<typeof cdnFallbackEndpointSchema> {
  return cdnFallbackEndpointSchema.parse({
    enabled: true,
    provider: row.provider,
    deliveryDomain: row.delivery_domain,
    cdnCnameTarget: row.cdn_cname_target ?? undefined,
    xhttpPath: row.xhttp_path,
    vlessencEnabled: Boolean(row.vlessenc_enabled),
    originLockdown: row.origin_lockdown,
    quotaGuardEnabled: Boolean(row.quota_guard_enabled),
    monthlyQuotaGb: row.monthly_quota_gb,
    xrayCdnListenHost: "127.0.0.1",
    xrayCdnListenPort: row.listen_port,
    serviceName: row.service_name,
    nginxConfName: row.nginx_conf_name,
    skipNginxOrigin: true,
    skipXrayService: true,
  });
}