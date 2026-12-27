import type { Database } from "bun:sqlite";
import { readPanelIdentityFile, PANEL_IDENTITY_PATH } from "../panel/panelIdentity";
import { findLocalPanelProfileId } from "../panel/panelLocalProfile";
import type { SshExecFn } from "./sshExec";

export type MgmtTunnelCdnEndpointHint = {
  deliveryDomain: string;
  originServerLabel: string;
  originIsPanel: boolean;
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
    return {
      deliveryDomain: row.delivery_domain,
      originServerLabel: label,
      originIsPanel: panelProfileId != null && row.origin_profile_id === panelProfileId,
    };
  });
}

export async function resolvePanelProfileIdForMgmtTunnel(
  db: Database,
  deps?: {
    masterKey: Uint8Array;
    sshExec?: SshExecFn;
    panelIdentityPath?: string;
    localExec?: (args: {
      cmd: string[];
      timeoutMs?: number;
    }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  },
): Promise<number | null> {
  const identity = await readPanelIdentityFile(deps?.panelIdentityPath ?? PANEL_IDENTITY_PATH);
  if (identity?.profileId != null) return identity.profileId;
  if (!deps?.masterKey || !deps.sshExec) return null;
  const localExec =
    deps.localExec ??
    (async (args) => {
      const proc = Bun.spawn(args.cmd, { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;
      return { exitCode, stdout, stderr };
    });
  return findLocalPanelProfileId(db, {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec,
    panelIdentityPath: deps.panelIdentityPath,
  });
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

export function buildMgmtTunnelCdnWarningPayload(
  db: Database,
  input: { cdnDomain?: string | null; panelProfileId: number | null },
): MgmtTunnelCdnWarningPayload {
  const cdnEndpoints = listMgmtTunnelCdnEndpointHints(db, input.panelProfileId);
  const cdnDomain = (input.cdnDomain ?? "").trim();
  const cdnOriginWarning = cdnDomain
    ? buildMgmtTunnelCdnOriginWarning(db, { cdnDomain, panelProfileId: input.panelProfileId })
    : null;
  return { cdnOriginWarning, cdnEndpoints };
}