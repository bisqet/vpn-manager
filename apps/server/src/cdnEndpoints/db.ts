import type { Database } from "bun:sqlite";
import { findNextFreePort, getProtectedPortsForProfile, loadUsedPortKeys } from "../relay/portAllocator";
import { generateVlessencKeyPairSync, randomHex } from "../relay/keys";
import { hasUsableCdnVlessenc } from "../relay/cdnFallback/secrets";
import type { RelayPairSecrets } from "../relay/types";
import {
  cdnEndpointCreateSchema,
  cdnEndpointPatchSchema,
  cdnEndpointRolesSchema,
  defaultXhttpPathForEndpoint,
  nginxConfNameForEndpoint,
  portPurposeForEndpoint,
  serviceNameForEndpoint,
  type CdnEndpointRow,
} from "./schema";
import {
  CDN_ENDPOINT_EDGE_TOKEN_COL,
  CDN_ENDPOINT_VLESS_DEC_COL,
  decodeCdnEndpointRow,
  encodeCdnEndpointSecretsForStorage,
} from "./rowSecrets";

const CDN_ENDPOINT_SELECT_COLS = `id, label, provider, origin_profile_id, delivery_domain, cdn_cname_target, xhttp_path,
  vlessenc_enabled, vlessenc_server_decryption, vlessenc_client_encryption, origin_lockdown, quota_guard_enabled,
  monthly_quota_gb, listen_port, service_name, nginx_conf_name, roles_json, edge_token_hex, notes, last_test_json,
  created_at, updated_at`;

function generateEndpointSecrets(vlessencEnabled: boolean): {
  edgeTokenHex: string;
  vlessencServerDecryption: string;
  vlessencClientEncryption: string;
} {
  const edgeTokenHex = randomHex(16);
  if (!vlessencEnabled) {
    return { edgeTokenHex, vlessencServerDecryption: "", vlessencClientEncryption: "" };
  }
  const pair = generateVlessencKeyPairSync();
  return {
    edgeTokenHex,
    vlessencServerDecryption: pair.decryption,
    vlessencClientEncryption: pair.encryption,
  };
}

export function ensureCdnEndpointVlessenc(db: Database, id: number): CdnEndpointRow | null {
  const row = getCdnEndpointRow(db, id);
  if (!row) return null;
  if (!row.vlessenc_enabled) return row;
  if (hasUsableCdnVlessenc(row.vlessenc_server_decryption, row.vlessenc_client_encryption)) {
    return row;
  }
  const pair = generateVlessencKeyPairSync();
  const stored = encodeCdnEndpointSecretsForStorage(db, {
    edgeTokenHex: row.edge_token_hex,
    vlessencServerDecryption: pair.decryption,
  });
  db.query(
    `UPDATE cdn_endpoints SET
      ${CDN_ENDPOINT_VLESS_DEC_COL} = ?,
      vlessenc_client_encryption = ?,
      updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    stored[CDN_ENDPOINT_VLESS_DEC_COL as keyof typeof stored],
    pair.encryption,
    id,
  );
  return getCdnEndpointRow(db, id);
}

export function allocateCdnEndpointListenPort(db: Database, originProfileId: number, endpointId: number): number {
  const protectedPorts = getProtectedPortsForProfile(db, originProfileId);
  const usedKeys = loadUsedPortKeys(db, originProfileId);
  const port = findNextFreePort({
    vpnProfileId: originProfileId,
    protocol: "tcp",
    basePort: 28_000,
    protectedPorts,
    usedKeys,
  });
  db.query(
    `INSERT INTO host_port_allocations
      (vpn_profile_id, relay_pair_id, backbone_link_key, side, protocol, bind_scope, port, purpose)
     VALUES (?, NULL, NULL, 'exit', 'tcp', 'loopback', ?, ?)`,
  ).run(originProfileId, port, portPurposeForEndpoint(endpointId));
  return port;
}

export function releaseCdnEndpointPort(db: Database, endpointId: number): void {
  db.query(`DELETE FROM host_port_allocations WHERE purpose = ?`).run(portPurposeForEndpoint(endpointId));
}

export function countRelayPairsReferencingEndpoint(db: Database, endpointId: number): number {
  const row = db
    .query<{ c: number }, [number]>(
      `SELECT COUNT(*) AS c FROM relay_pairs
       WHERE CAST(json_extract(config_json, '$.cdnEndpointId') AS INTEGER) = ?`,
    )
    .get(endpointId);
  return row?.c ?? 0;
}

export function getCdnEndpointRow(db: Database, id: number): CdnEndpointRow | null {
  const row = db
    .query<CdnEndpointRow, [number]>(`SELECT ${CDN_ENDPOINT_SELECT_COLS} FROM cdn_endpoints WHERE id = ?`)
    .get(id);
  return row ? decodeCdnEndpointRow(db, row) : null;
}

export function listCdnEndpointRows(db: Database): CdnEndpointRow[] {
  return db
    .query<CdnEndpointRow, []>(`SELECT ${CDN_ENDPOINT_SELECT_COLS} FROM cdn_endpoints ORDER BY id ASC`)
    .all()
    .map((row) => decodeCdnEndpointRow(db, row));
}

export function createCdnEndpoint(db: Database, raw: unknown): CdnEndpointRow {
  const input = cdnEndpointCreateSchema.parse(raw);
  const profile = db
    .query<{ id: number }, [number]>(`SELECT id FROM vpn_profiles WHERE id = ?`)
    .get(input.originProfileId);
  if (!profile) {
    throw new Error("originProfileId not found");
  }

  const vlessencEnabled = input.vlessencEnabled ?? true;
  const secrets = generateEndpointSecrets(vlessencEnabled);
  const storedSecrets = encodeCdnEndpointSecretsForStorage(db, {
    edgeTokenHex: secrets.edgeTokenHex,
    vlessencServerDecryption: secrets.vlessencServerDecryption,
  });
  const rolesJson = JSON.stringify(cdnEndpointRolesSchema.parse(input.roles ?? undefined));

  const tx = db.transaction(() => {
    db.query(
      `INSERT INTO cdn_endpoints (
        label, provider, origin_profile_id, delivery_domain, cdn_cname_target, xhttp_path,
        vlessenc_enabled, ${CDN_ENDPOINT_VLESS_DEC_COL}, vlessenc_client_encryption,
        origin_lockdown, quota_guard_enabled, monthly_quota_gb,
        listen_port, service_name, nginx_conf_name, roles_json, ${CDN_ENDPOINT_EDGE_TOKEN_COL}, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', 'pending', ?, ?, ?)`,
    ).run(
      input.label.trim(),
      input.provider,
      input.originProfileId,
      input.deliveryDomain.trim(),
      input.cdnCnameTarget?.trim() || null,
      input.xhttpPath?.trim() || "/assets/v2/feed",
      vlessencEnabled ? 1 : 0,
      storedSecrets[CDN_ENDPOINT_VLESS_DEC_COL as keyof typeof storedSecrets],
      secrets.vlessencClientEncryption,
      input.originLockdown ?? "prep",
      (input.quotaGuardEnabled ?? true) ? 1 : 0,
      input.monthlyQuotaGb ?? 1000,
      rolesJson,
      storedSecrets[CDN_ENDPOINT_EDGE_TOKEN_COL as keyof typeof storedSecrets],
      input.notes ?? null,
    );
    const id = Number((db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
    const xhttpPath = input.xhttpPath?.trim() || defaultXhttpPathForEndpoint(id);
    const listenPort = allocateCdnEndpointListenPort(db, input.originProfileId, id);
    db.query(
      `UPDATE cdn_endpoints SET
        xhttp_path = ?, listen_port = ?, service_name = ?, nginx_conf_name = ?,
        updated_at = datetime('now')
       WHERE id = ?`,
    ).run(xhttpPath, listenPort, serviceNameForEndpoint(id), nginxConfNameForEndpoint(id), id);
    return getCdnEndpointRow(db, id)!;
  });
  return tx();
}

export function patchCdnEndpoint(db: Database, id: number, raw: unknown): CdnEndpointRow | null {
  const input = cdnEndpointPatchSchema.parse(raw);
  const existing = getCdnEndpointRow(db, id);
  if (!existing) return null;

  const rolesJson =
    input.roles !== undefined ? JSON.stringify(cdnEndpointRolesSchema.parse(input.roles)) : existing.roles_json;

  db.query(
    `UPDATE cdn_endpoints SET
      label = COALESCE(?, label),
      provider = COALESCE(?, provider),
      delivery_domain = COALESCE(?, delivery_domain),
      cdn_cname_target = COALESCE(?, cdn_cname_target),
      xhttp_path = COALESCE(?, xhttp_path),
      vlessenc_enabled = COALESCE(?, vlessenc_enabled),
      origin_lockdown = COALESCE(?, origin_lockdown),
      quota_guard_enabled = COALESCE(?, quota_guard_enabled),
      monthly_quota_gb = COALESCE(?, monthly_quota_gb),
      roles_json = ?,
      notes = COALESCE(?, notes),
      updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    input.label?.trim() ?? null,
    input.provider ?? null,
    input.deliveryDomain?.trim() ?? null,
    input.cdnCnameTarget !== undefined ? input.cdnCnameTarget?.trim() || null : null,
    input.xhttpPath?.trim() ?? null,
    input.vlessencEnabled !== undefined ? (input.vlessencEnabled ? 1 : 0) : null,
    input.originLockdown ?? null,
    input.quotaGuardEnabled !== undefined ? (input.quotaGuardEnabled ? 1 : 0) : null,
    input.monthlyQuotaGb ?? null,
    rolesJson,
    input.notes !== undefined ? input.notes : null,
    id,
  );
  const refreshed = ensureCdnEndpointVlessenc(db, id);
  return refreshed ?? getCdnEndpointRow(db, id);
}

export function deleteCdnEndpoint(db: Database, id: number, force: boolean): { ok: true } | { ok: false; reason: string } {
  const refs = countRelayPairsReferencingEndpoint(db, id);
  if (refs > 0 && !force) {
    return { ok: false, reason: `${refs} relay pair(s) still reference this endpoint` };
  }
  const tx = db.transaction(() => {
    releaseCdnEndpointPort(db, id);
    db.query(`DELETE FROM cdn_endpoints WHERE id = ?`).run(id);
  });
  tx();
  return { ok: true };
}

export function endpointSecretsForRelay(row: CdnEndpointRow): Pick<
  RelayPairSecrets,
  "cdnEdgeTokenHex" | "cdnVlessencServerDecryption" | "cdnVlessencClientEncryption"
> {
  return {
    cdnEdgeTokenHex: row[CDN_ENDPOINT_EDGE_TOKEN_COL as keyof CdnEndpointRow] as string,
    cdnVlessencServerDecryption: row.vlessenc_enabled
      ? (row[CDN_ENDPOINT_VLESS_DEC_COL as keyof CdnEndpointRow] as string)
      : undefined,
    cdnVlessencClientEncryption: row.vlessenc_enabled ? row.vlessenc_client_encryption : undefined,
  };
}