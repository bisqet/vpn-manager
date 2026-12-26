import type { Database } from "bun:sqlite";
import { maskSecret } from "../relay/cdnFallback/secrets";
import { countRelayPairsReferencingEndpoint } from "./db";
import { cdnEndpointRolesSchema, type CdnEndpointRow } from "./schema";

export type CdnEndpointDto = {
  id: number;
  label: string;
  provider: string;
  originProfileId: number;
  originLabel: string | null;
  originHost: string | null;
  deliveryDomain: string;
  cdnCnameTarget: string | null;
  xhttpPath: string;
  vlessencEnabled: boolean;
  originLockdown: string;
  quotaGuardEnabled: boolean;
  monthlyQuotaGb: number;
  listenPort: number;
  serviceName: string;
  nginxConfName: string;
  roles: string[];
  edgeTokenMasked: string;
  notes: string | null;
  lastTest: unknown | null;
  attachedChainCount: number;
  createdAt: string;
  updatedAt: string;
};

export function toCdnEndpointDto(db: Database, row: CdnEndpointRow): CdnEndpointDto {
  const profile = db
    .query<{ label: string; host: string }, [number]>(
      `SELECT label, host FROM vpn_profiles WHERE id = ?`,
    )
    .get(row.origin_profile_id);
  let lastTest: unknown | null = null;
  if (row.last_test_json) {
    try {
      lastTest = JSON.parse(row.last_test_json) as unknown;
    } catch {
      lastTest = null;
    }
  }
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    originProfileId: row.origin_profile_id,
    originLabel: profile?.label ?? null,
    originHost: profile?.host ?? null,
    deliveryDomain: row.delivery_domain,
    cdnCnameTarget: row.cdn_cname_target,
    xhttpPath: row.xhttp_path,
    vlessencEnabled: Boolean(row.vlessenc_enabled),
    originLockdown: row.origin_lockdown,
    quotaGuardEnabled: Boolean(row.quota_guard_enabled),
    monthlyQuotaGb: row.monthly_quota_gb,
    listenPort: row.listen_port,
    serviceName: row.service_name,
    nginxConfName: row.nginx_conf_name,
    roles: cdnEndpointRolesSchema.parse(JSON.parse(row.roles_json)),
    edgeTokenMasked: maskSecret(row.edge_token_hex),
    notes: row.notes,
    lastTest,
    attachedChainCount: countRelayPairsReferencingEndpoint(db, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}