import type { Database } from "bun:sqlite";
import {
  PANEL_IDENTITY_PATH,
  readNginxPanelHostPort,
  readPanelIdentityFile,
} from "../panel/panelIdentity";
import { findLocalProfileIdByHostIpOnly, profileIdForPanelHost } from "../panel/panelLocalProfile";

export type MgmtTunnelCdnEndpointHint = {
  deliveryDomain: string;
  originServerLabel: string;
  /** `null` when the panel profile could not be identified locally. */
  originIsPanel: boolean | null;
};

export type MgmtTunnelLocalResolveDeps = {
  panelIdentityPath?: string;
  localExec?: (args: {
    cmd: string[];
    timeoutMs?: number;
  }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
};

function profileOriginLabel(
  db: Database,
  profileId: number,
): { label: string } | null {
  return (
    db
      .query<{ label: string }, [number]>(`SELECT label FROM vpn_profiles WHERE id = ?`)
      .get(profileId) ?? null
  );
}

export function vpnProfileExists(db: Database, profileId: number): boolean {
  return Boolean(
    db.query<{ ok: number }, [number]>(`SELECT 1 AS ok FROM vpn_profiles WHERE id = ?`).get(profileId),
  );
}

export function hasAnyCdnEndpoints(db: Database): boolean {
  const row = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM cdn_endpoints`).get();
  return (row?.c ?? 0) > 0;
}

export function listMgmtTunnelCdnEndpointHints(
  db: Database,
  panelProfileId: number | null,
): MgmtTunnelCdnEndpointHint[] {
  const rows = db
    .query<{ delivery_domain: string; origin_profile_id: number }, []>(
      `SELECT delivery_domain, origin_profile_id FROM cdn_endpoints ORDER BY id ASC`,
    )
    .all();

  return rows.map((row) => {
    const profile = profileOriginLabel(db, row.origin_profile_id);
    const label = profile?.label ?? `Profile #${row.origin_profile_id}`;
    const originIsPanel: boolean | null =
      panelProfileId == null ? null : row.origin_profile_id === panelProfileId;
    return {
      deliveryDomain: row.delivery_domain,
      originServerLabel: label,
      originIsPanel,
    };
  });
}

/**
 * Local-only panel profile resolution: identity file (if row exists) → local IPs →
 * nginx `server_name` only when IP match finds nothing. No remote SSH.
 */
export async function resolvePanelProfileIdForMgmtTunnel(
  db: Database,
  deps?: MgmtTunnelLocalResolveDeps,
): Promise<number | null> {
  const localExec =
    deps?.localExec ??
    (async (args) => {
      const proc = Bun.spawn(args.cmd, { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;
      return { exitCode, stdout, stderr };
    });

  const identityPath = deps?.panelIdentityPath ?? PANEL_IDENTITY_PATH;
  const identity = await readPanelIdentityFile(identityPath);
  if (identity?.profileId != null && vpnProfileExists(db, identity.profileId)) {
    return identity.profileId;
  }

  const fromIp = await findLocalProfileIdByHostIpOnly(db, localExec);
  if (fromIp != null) {
    return fromIp;
  }

  const nginx = await readNginxPanelHostPort(localExec);
  if (nginx) {
    return profileIdForPanelHost(db, nginx.host);
  }

  return null;
}

export function buildMgmtTunnelCdnOriginWarning(
  db: Database,
  input: { cdnDomain: string; panelProfileId: number | null },
): string | null {
  const domain = input.cdnDomain.trim();
  if (!domain || input.panelProfileId == null) {
    return null;
  }

  const endpoint = db
    .query<{ origin_profile_id: number }, [string]>(
      `SELECT origin_profile_id FROM cdn_endpoints
       WHERE lower(delivery_domain) = lower(?)
       LIMIT 1`,
    )
    .get(domain);

  if (!endpoint || endpoint.origin_profile_id === input.panelProfileId) {
    return null;
  }

  const origin = profileOriginLabel(db, endpoint.origin_profile_id);
  const originLabel = origin?.label ?? `profile #${endpoint.origin_profile_id}`;
  return `CDN endpoint for ${domain} uses origin server “${originLabel}”. For a CDN WebSocket management tunnel, the CDN origin must be this panel server.`;
}

export type MgmtTunnelCdnWarningPayload = {
  cdnOriginWarning: string | null;
  cdnEndpoints: MgmtTunnelCdnEndpointHint[];
};

export async function buildMgmtTunnelCdnWarningPayload(
  db: Database,
  input: {
    cdnDomain?: string | null;
    localDeps?: MgmtTunnelLocalResolveDeps;
  },
): Promise<MgmtTunnelCdnWarningPayload> {
  if (!hasAnyCdnEndpoints(db)) {
    return { cdnOriginWarning: null, cdnEndpoints: [] };
  }

  const panelProfileId = await resolvePanelProfileIdForMgmtTunnel(db, input.localDeps);
  const cdnEndpoints = listMgmtTunnelCdnEndpointHints(db, panelProfileId);
  const cdnDomain = (input.cdnDomain ?? "").trim();
  const cdnOriginWarning = cdnDomain
    ? buildMgmtTunnelCdnOriginWarning(db, { cdnDomain, panelProfileId })
    : null;
  return { cdnOriginWarning, cdnEndpoints };
}