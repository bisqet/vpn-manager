import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { decryptVpnPassword, encryptVpnPassword } from "../crypto/vpnSecret";
import { generateRealityClientMaterial } from "../xui/realityKeyMaterial";
import {
  decodeMgmtTunnelClientUuid,
  encodeMgmtTunnelClientUuid,
  MGMT_TUNNEL_CLIENT_UUID_COL,
} from "./mgmtTunnelClientUuid";

export type MgmtTunnelMode = "none" | "vless-reality" | "cdn-ws";

export const MGMT_TUNNEL_LOCAL_PORT_MIN = 22100;
export const MGMT_TUNNEL_LOCAL_PORT_MAX = 22999;
export const DEFAULT_MGMT_REALITY_PORT = 24443;
export const DEFAULT_MGMT_REALITY_SNI = "www.microsoft.com";
export const DEFAULT_MGMT_CDN_PATH = "/mgmt-tunnel";
export const DEFAULT_MGMT_CDN_ORIGIN_PORT = 24444;
export const BOOTSTRAP_TOKEN_TTL_MS = 15 * 60 * 1000;

export type MgmtTunnelPanelSettings = {
  panelHost: string;
  realityPort: number;
  realitySni: string;
  realityShortId: string;
  realityPublicKey: string;
  realityPrivateKey: string;
  cdnOriginPort: number;
  cdnPath: string | null;
  updatedAt: string;
};

type PanelSettingsRow = {
  panel_host: string;
  reality_port: number;
  reality_sni: string;
  reality_short_id: string;
  reality_public_key: string;
  reality_private_key_ciphertext: Uint8Array;
  reality_private_key_nonce: Uint8Array;
  cdn_origin_port: number;
  cdn_path: string | null;
  updated_at: string;
};

type ProfileMgmtTunnelStoredRow = {
  id: number;
  profile_id: number;
  mode: MgmtTunnelMode;
  enabled: number;
  local_port: number;
  reverse_domain: string;
  panel_host: string | null;
  reality_port: number | null;
  reality_sni: string | null;
  cdn_domain: string | null;
  cdn_path: string | null;
  cdn_origin_port: number | null;
  created_at: string;
  updated_at: string;
};

export type ProfileMgmtTunnelRow = ProfileMgmtTunnelStoredRow & {
  clientUuid: string;
};

function mapProfileMgmtTunnelRow(
  db: Database,
  row: ProfileMgmtTunnelStoredRow & Record<string, string>,
): ProfileMgmtTunnelRow {
  const storedUuid = row[MGMT_TUNNEL_CLIENT_UUID_COL]!;
  const { [MGMT_TUNNEL_CLIENT_UUID_COL]: _drop, ...rest } = row;
  return {
    ...(rest as ProfileMgmtTunnelStoredRow),
    clientUuid: decodeMgmtTunnelClientUuid(db, storedUuid),
  };
}

export type ProfileMgmtTunnelDto = {
  profileId: number;
  mode: MgmtTunnelMode;
  enabled: boolean;
  localPort: number;
  reverseDomain: string;
  panelHost: string | null;
  realityPort: number | null;
  realitySni: string | null;
  cdnDomain: string | null;
  cdnPath: string | null;
  cdnOriginPort: number | null;
  createdAt: string;
  updatedAt: string;
};

export type ProfileMgmtTunnelSummary = {
  enabled: boolean;
  mode: MgmtTunnelMode;
  localPort: number | null;
  cdnDomain: string | null;
};

export function toProfileMgmtTunnelDto(row: ProfileMgmtTunnelRow): ProfileMgmtTunnelDto {
  return {
    profileId: row.profile_id,
    mode: row.mode,
    enabled: row.enabled === 1,
    localPort: row.local_port,
    reverseDomain: row.reverse_domain,
    panelHost: row.panel_host,
    realityPort: row.reality_port,
    realitySni: row.reality_sni,
    cdnDomain: row.cdn_domain,
    cdnPath: row.cdn_path,
    cdnOriginPort: row.cdn_origin_port,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toProfileMgmtTunnelSummary(
  row: ProfileMgmtTunnelRow | null | undefined,
): ProfileMgmtTunnelSummary | null {
  if (!row || row.enabled !== 1 || row.mode === "none") {
    return null;
  }
  return {
    enabled: true,
    mode: row.mode,
    localPort: row.local_port,
    cdnDomain: row.cdn_domain,
  };
}

export async function ensureMgmtTunnelPanelSettings(
  db: Database,
  masterKey: Uint8Array,
): Promise<MgmtTunnelPanelSettings> {
  const existing = db
    .query<PanelSettingsRow, []>(
      `SELECT
        panel_host,
        reality_port,
        reality_sni,
        reality_short_id,
        reality_public_key,
        reality_private_key_ciphertext,
        reality_private_key_nonce,
        cdn_origin_port,
        cdn_path,
        updated_at
       FROM mgmt_tunnel_panel_settings
       WHERE id = 1`,
    )
    .get();

  if (existing) {
    const realityPrivateKey = await decryptVpnPassword(
      masterKey,
      existing.reality_private_key_ciphertext,
      existing.reality_private_key_nonce,
    );
    return {
      panelHost: existing.panel_host,
      realityPort: existing.reality_port,
      realitySni: existing.reality_sni,
      realityShortId: existing.reality_short_id,
      realityPublicKey: existing.reality_public_key,
      realityPrivateKey,
      cdnOriginPort: existing.cdn_origin_port,
      cdnPath: existing.cdn_path,
      updatedAt: existing.updated_at,
    };
  }

  const mat = await generateRealityClientMaterial();
  const encrypted = await encryptVpnPassword(masterKey, mat.realityPrivateKeyB64);

  db.query(
    `INSERT OR IGNORE INTO mgmt_tunnel_panel_settings (
      id,
      panel_host,
      reality_port,
      reality_sni,
      reality_short_id,
      reality_public_key,
      reality_private_key_ciphertext,
      reality_private_key_nonce,
      cdn_origin_port
    ) VALUES (1, '', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    DEFAULT_MGMT_REALITY_PORT,
    DEFAULT_MGMT_REALITY_SNI,
    mat.shortId,
    mat.realityPublicKeyB64,
    encrypted.ciphertext,
    encrypted.nonce,
    DEFAULT_MGMT_CDN_ORIGIN_PORT,
  );

  return ensureMgmtTunnelPanelSettings(db, masterKey);
}

export function updateMgmtTunnelPanelDefaults(
  db: Database,
  patch: {
    panelHost?: string;
    realityPort?: number;
    realitySni?: string;
    cdnOriginPort?: number;
  },
): void {
  const sets: string[] = [];
  const params: (string | number)[] = [];
  if (patch.panelHost !== undefined) {
    sets.push("panel_host = ?");
    params.push(patch.panelHost);
  }
  if (patch.realityPort !== undefined) {
    sets.push("reality_port = ?");
    params.push(patch.realityPort);
  }
  if (patch.realitySni !== undefined) {
    sets.push("reality_sni = ?");
    params.push(patch.realitySni);
  }
  if (patch.cdnOriginPort !== undefined) {
    sets.push("cdn_origin_port = ?");
    params.push(patch.cdnOriginPort);
  }
  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  db.query(`UPDATE mgmt_tunnel_panel_settings SET ${sets.join(", ")} WHERE id = 1`).run(...params);
}

/** Repoint: bridge config reads per-tunnel panel_host — update enabled rows before render. */
export function updateEnabledMgmtTunnelPanelHosts(db: Database, panelHost: string): void {
  db.query(
    `UPDATE vpn_profile_mgmt_tunnels
     SET panel_host = ?, updated_at = datetime('now')
     WHERE enabled = 1 AND mode != 'none'`,
  ).run(panelHost);
}

const MGMT_TUNNEL_SELECT = `
          id,
          profile_id,
          mode,
          enabled,
          local_port,
          ${MGMT_TUNNEL_CLIENT_UUID_COL},
          reverse_domain,
          panel_host,
          reality_port,
          reality_sni,
          cdn_domain,
          cdn_path,
          cdn_origin_port,
          created_at,
          updated_at`;

export function getProfileMgmtTunnel(
  db: Database,
  profileId: number,
): ProfileMgmtTunnelRow | null {
  const raw = db
    .query<ProfileMgmtTunnelStoredRow & Record<string, string>, [number]>(
      `SELECT ${MGMT_TUNNEL_SELECT}
         FROM vpn_profile_mgmt_tunnels
         WHERE profile_id = ?`,
    )
    .get(profileId);
  return raw ? mapProfileMgmtTunnelRow(db, raw) : null;
}

export function listAllProfileMgmtTunnels(db: Database): ProfileMgmtTunnelRow[] {
  return db
    .query<ProfileMgmtTunnelStoredRow & Record<string, string>, []>(
      `SELECT ${MGMT_TUNNEL_SELECT}
       FROM vpn_profile_mgmt_tunnels
       ORDER BY profile_id ASC`,
    )
    .all()
    .map((row) => mapProfileMgmtTunnelRow(db, row));
}

export type EnabledTunnelWithSshPort = ProfileMgmtTunnelRow & {
  ssh_port: number;
};

export function listEnabledMgmtTunnelsWithSshPort(db: Database): EnabledTunnelWithSshPort[] {
  return db
    .query<
      ProfileMgmtTunnelStoredRow & Record<string, string> & { ssh_port: number },
      []
    >(
      `SELECT
        t.id,
        t.profile_id,
        t.mode,
        t.enabled,
        t.local_port,
        t.${MGMT_TUNNEL_CLIENT_UUID_COL},
        t.reverse_domain,
        t.panel_host,
        t.reality_port,
        t.reality_sni,
        t.cdn_domain,
        t.cdn_path,
        t.cdn_origin_port,
        t.created_at,
        t.updated_at,
        p.ssh_port
       FROM vpn_profile_mgmt_tunnels t
       INNER JOIN vpn_profiles p ON p.id = t.profile_id
       WHERE t.enabled = 1 AND t.mode != 'none'
       ORDER BY t.profile_id ASC`,
    )
    .all()
    .map((row) => {
      const { ssh_port, ...tunnel } = row;
      return { ...mapProfileMgmtTunnelRow(db, tunnel), ssh_port };
    });
}

export function allocateMgmtTunnelLocalPort(db: Database): number {
  const used = new Set(
    db
      .query<{ local_port: number }, []>("SELECT local_port FROM vpn_profile_mgmt_tunnels")
      .all()
      .map((r) => r.local_port),
  );
  for (let port = MGMT_TUNNEL_LOCAL_PORT_MIN; port <= MGMT_TUNNEL_LOCAL_PORT_MAX; port++) {
    if (!used.has(port)) {
      return port;
    }
  }
  throw new Error("No available local ports for management reverse tunnels");
}

export function upsertProfileMgmtTunnel(
  db: Database,
  input: {
    profileId: number;
    mode: "vless-reality" | "cdn-ws";
    panelHost?: string | null;
    realityPort?: number | null;
    realitySni?: string | null;
    cdnDomain?: string | null;
    cdnPath?: string | null;
    cdnOriginPort?: number | null;
  },
): ProfileMgmtTunnelRow {
  const existing = getProfileMgmtTunnel(db, input.profileId);
  if (existing) {
    db.query(
      `UPDATE vpn_profile_mgmt_tunnels
       SET
         mode = ?,
         enabled = 1,
         panel_host = ?,
         reality_port = ?,
         reality_sni = ?,
         cdn_domain = ?,
         cdn_path = ?,
         cdn_origin_port = ?,
         updated_at = datetime('now')
       WHERE profile_id = ?`,
    ).run(
      input.mode,
      input.panelHost ?? existing.panel_host,
      input.realityPort ?? existing.reality_port,
      input.realitySni ?? existing.reality_sni,
      input.cdnDomain ?? existing.cdn_domain,
      input.cdnPath ?? existing.cdn_path,
      input.cdnOriginPort ?? existing.cdn_origin_port,
      input.profileId,
    );
    return getProfileMgmtTunnel(db, input.profileId)!;
  }

  const localPort = allocateMgmtTunnelLocalPort(db);
  const clientUuidPlain = crypto.randomUUID();
  const clientUuidStored = encodeMgmtTunnelClientUuid(db, clientUuidPlain);
  const reverseDomain = `srv-${input.profileId}.mgmt.internal`;

  db.query(
    `INSERT INTO vpn_profile_mgmt_tunnels (
      profile_id,
      mode,
      enabled,
      local_port,
      ${MGMT_TUNNEL_CLIENT_UUID_COL},
      reverse_domain,
      panel_host,
      reality_port,
      reality_sni,
      cdn_domain,
      cdn_path,
      cdn_origin_port
    ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.profileId,
    input.mode,
    localPort,
    clientUuidStored,
    reverseDomain,
    input.panelHost ?? null,
    input.realityPort ?? null,
    input.realitySni ?? null,
    input.cdnDomain ?? null,
    input.cdnPath ?? null,
    input.cdnOriginPort ?? null,
  );

  return getProfileMgmtTunnel(db, input.profileId)!;
}

export function disableProfileMgmtTunnel(db: Database, profileId: number): boolean {
  const res = db
    .query(
      `UPDATE vpn_profile_mgmt_tunnels
       SET enabled = 0, mode = 'none', updated_at = datetime('now')
       WHERE profile_id = ?`,
    )
    .run(profileId);
  db.query("DELETE FROM mgmt_tunnel_bootstrap_tokens WHERE profile_id = ?").run(profileId);
  return res.changes > 0;
}

export function hashBootstrapToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function createMgmtTunnelBootstrapToken(
  db: Database,
  profileId: number,
  opts?: { ttlMs?: number; nowMs?: number },
): { rawToken: string; expiresAtMs: number; expiresAt: string } {
  const nowMs = opts?.nowMs ?? Date.now();
  const ttlMs = opts?.ttlMs ?? BOOTSTRAP_TOKEN_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;

  // Clean up expired or previously unused tokens for this profile so only fresh ones exist
  db.query(
    "DELETE FROM mgmt_tunnel_bootstrap_tokens WHERE expires_at_ms <= ? OR (profile_id = ? AND used_at_ms IS NULL)",
  ).run(nowMs, profileId);

  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const rawToken = Buffer.from(bytes).toString("base64url");
  const tokenHash = hashBootstrapToken(rawToken);

  db.query(
    `INSERT INTO mgmt_tunnel_bootstrap_tokens (profile_id, token_hash, expires_at_ms)
     VALUES (?, ?, ?)`,
  ).run(profileId, tokenHash, expiresAtMs);

  return {
    rawToken,
    expiresAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function consumeMgmtTunnelBootstrapToken(
  db: Database,
  rawToken: string,
  opts?: { nowMs?: number },
): { profileId: number } | null {
  if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
    return null;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  const tokenHash = hashBootstrapToken(rawToken);

  const row = db
    .query<{ id: number; profile_id: number }, [string, number]>(
      `SELECT id, profile_id
       FROM mgmt_tunnel_bootstrap_tokens
       WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ?`,
    )
    .get(tokenHash, nowMs);

  if (!row) {
    return null;
  }

  const upd = db
    .query(
      `UPDATE mgmt_tunnel_bootstrap_tokens
       SET used_at_ms = ?
       WHERE id = ? AND used_at_ms IS NULL AND expires_at_ms > ?`,
    )
    .run(nowMs, row.id, nowMs);

  if (upd.changes !== 1) {
    return null;
  }

  return { profileId: row.profile_id };
}
