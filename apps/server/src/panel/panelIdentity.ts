import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { readFile, rename, writeFile } from "node:fs/promises";
import { buildRecommendedPanelUrl } from "./panelPublicUrl";
import { getAppSettings } from "../db/appSettings";
import { normalizeWebBasePathSlug } from "../security/webBasePath";
import type { LocalProfileLookupDeps } from "./panelLocalProfile";
import { findLocalProfileIdByMachineOrIp, profileIdForPanelHost } from "./panelLocalProfile";
import { resolveProfileSshConnection } from "./profileSshConn";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { OWNER_JSON_PATH, parseOwnerJson } from "./ownerFence";
import { getPanelControlPlane } from "./controlPlaneDb";

export const PANEL_IDENTITY_PATH = "/etc/vpn-manager/panel-identity.json";
export const DEFAULT_PANEL_PORT = 2053;

export type PanelIdentityFile = {
  panelUrl: string;
  profileId: number | null;
};

export type ResolvedPanelIdentity = {
  panelUrl: string;
  panelHost: string;
  panelPort: number;
  profileId: number | null;
};

export function panelIdentityPathFromDeps(deps: {
  sourceConfigDir?: string;
  panelIdentityPath?: string;
}): string {
  if (deps.panelIdentityPath) return deps.panelIdentityPath;
  if (deps.sourceConfigDir) return join(deps.sourceConfigDir, "panel-identity.json");
  return PANEL_IDENTITY_PATH;
}

export async function readPanelIdentityFile(path = PANEL_IDENTITY_PATH): Promise<PanelIdentityFile | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as PanelIdentityFile;
    if (typeof parsed.panelUrl !== "string" || !parsed.panelUrl.trim()) return null;
    const profileId =
      parsed.profileId == null || !Number.isInteger(parsed.profileId) ? null : parsed.profileId;
    return { panelUrl: parsed.panelUrl.trim(), profileId };
  } catch {
    return null;
  }
}

export async function writePanelIdentityFile(
  identity: PanelIdentityFile,
  path = PANEL_IDENTITY_PATH,
): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const { mkdir } = await import("node:fs/promises");
  if (dir) await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(identity, null, 2)}\n`;
  await writeFile(tmp, body, { mode: 0o600 });
  await rename(tmp, path);
}

export function renderWritePanelIdentityRemoteScript(identity: PanelIdentityFile): string {
  const payload = JSON.stringify(identity);
  const escaped = payload.replace(/'/g, `'\\''`);
  return `set -euo pipefail
install -d -m 700 /etc/vpn-manager
tmp=$(mktemp /etc/vpn-manager/panel-identity.json.XXXXXX)
printf '%s\\n' '${escaped}' > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" ${PANEL_IDENTITY_PATH}
echo PANEL_IDENTITY_OK`;
}

export async function writePanelIdentityOnRemote(
  deps: { sshExec: import("../vpn/sshExec").SshExecFn },
  ssh: ProfileSshTarget,
  identity: PanelIdentityFile,
): Promise<void> {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
    remoteScript: renderWritePanelIdentityRemoteScript(identity),
    timeoutMs: 60_000,
  });
  if (res.code !== 0 || !res.stdout.includes("PANEL_IDENTITY_OK")) {
    throw new Error(res.stderr?.trim() || res.stdout?.trim() || "panel identity write failed");
  }
}

export function parseNginxPanelHostPort(nginxText: string): { host: string; port: number } | null {
  const listenMatch = nginxText.match(/^\s*listen\s+(\d+)\s+/m);
  const port = listenMatch ? Number(listenMatch[1]) : DEFAULT_PANEL_PORT;
  const serverBlock = nginxText.match(/server_name\s+([^;]+);/);
  if (!serverBlock) return null;
  const names = serverBlock[1]
    .trim()
    .split(/\s+/)
    .filter((n) => n && n !== "_" && !n.startsWith("*"));
  const host = names[0];
  if (!host) return null;
  return { host, port: Number.isFinite(port) ? port : DEFAULT_PANEL_PORT };
}

export async function readNginxPanelHostPort(
  localExec: LocalProfileLookupDeps["localExec"],
  nginxPath = "/etc/nginx/sites-available/vpn-manager",
): Promise<{ host: string; port: number } | null> {
  try {
    const res = await localExec({ cmd: ["cat", nginxPath], timeoutMs: 10_000 });
    if (res.exitCode !== 0) return null;
    return parseNginxPanelHostPort(res.stdout);
  } catch {
    return null;
  }
}

function identityDeps(deps: LocalProfileLookupDeps): LocalProfileLookupDeps {
  return {
    ...deps,
    panelIdentityPath: deps.panelIdentityPath ?? panelIdentityPathFromDeps(deps),
  };
}

export async function resolveLocalPanelIdentity(
  db: Database,
  deps: LocalProfileLookupDeps,
): Promise<ResolvedPanelIdentity> {
  const resolved = await tryResolveLocalPanelIdentity(db, deps);
  if (!resolved) {
    throw new Error(
      "Cannot resolve local panel identity: missing panel-identity.json, nginx vhost, and no local vpn_profiles row",
    );
  }
  return resolved;
}

export async function tryResolveLocalPanelIdentity(
  db: Database,
  deps: LocalProfileLookupDeps,
): Promise<ResolvedPanelIdentity | null> {
  const d = identityDeps(deps);
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);

  const fromFile = await readPanelIdentityFile(d.panelIdentityPath ?? PANEL_IDENTITY_PATH);
  if (fromFile) {
    try {
      const u = new URL(fromFile.panelUrl);
      let profileId = fromFile.profileId;
      if (profileId == null) {
        profileId = await findLocalProfileIdByMachineOrIp(db, d);
      }
      return {
        panelUrl: fromFile.panelUrl,
        panelHost: u.hostname,
        panelPort: u.port ? Number(u.port) : u.protocol === "http:" ? 80 : 443,
        profileId,
      };
    } catch {
      /* fall through */
    }
  }

  const nginx = await readNginxPanelHostPort(d.localExec);
  if (nginx) {
    const panelUrl = buildRecommendedPanelUrl({
      panelHost: nginx.host,
      panelPort: nginx.port,
      webBasePathSlug: slug,
    });
    const profileId = await findLocalProfileIdByMachineOrIp(db, d);
    return { panelUrl, panelHost: nginx.host, panelPort: nginx.port, profileId };
  }

  const profileId = await findLocalProfileIdByMachineOrIp(db, d);
  if (profileId != null) {
    const row = db
      .query<{ host: string }, [number]>(`SELECT host FROM vpn_profiles WHERE id = ?`)
      .get(profileId);
    const host = row?.host?.trim();
    if (host) {
      const panelUrl = buildRecommendedPanelUrl({
        panelHost: host,
        panelPort: DEFAULT_PANEL_PORT,
        webBasePathSlug: slug,
      });
      return { panelUrl, panelHost: host, panelPort: DEFAULT_PANEL_PORT, profileId };
    }
  }

  return null;
}

export function resolveFormerPrimaryProfileId(
  db: Database,
  before: { standby_source_profile_id: number | null; standby_source_url: string | null },
): number | null {
  if (before.standby_source_profile_id != null) return before.standby_source_profile_id;
  if (before.standby_source_url) {
    try {
      const host = new URL(before.standby_source_url).hostname;
      return profileIdForPanelHost(db, host);
    } catch {
      return null;
    }
  }
  return null;
}

const READ_OWNER_SCRIPT = `set -euo pipefail
if [ -f ${OWNER_JSON_PATH} ]; then
  cat ${OWNER_JSON_PATH}
else
  echo '{}'
fi
`;

export type EpochProbeNodeResult = {
  reachable: boolean;
  epoch: number | null;
  detail: string;
};

export async function highestOwnerEpochOnReachableProfiles(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: import("../vpn/sshExec").SshExecFn;
  overallDeadlineMs?: number;
  onNodeProbed?: (
    node: { profileId: number; label: string },
    result: EpochProbeNodeResult,
  ) => void;
}): Promise<number> {
  const settings = getAppSettings(opts.db);
  const localEpoch = getPanelControlPlane(opts.db).epoch;
  if (!settings.vpnSshEnabled) {
    return localEpoch;
  }
  let maxEpoch = localEpoch;
  const deadlineAt = Date.now() + (opts.overallDeadlineMs ?? 15_000);
  const rows = opts.db
    .query<{ id: number; label: string }, []>(`SELECT id, label FROM vpn_profiles ORDER BY id`)
    .all();

  const probeOne = async (row: { id: number; label: string }): Promise<number> => {
    const node = { profileId: row.id, label: row.label };
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      opts.onNodeProbed?.(node, {
        reachable: false,
        epoch: null,
        detail: "unreachable (epoch probe deadline)",
      });
      return localEpoch;
    }
    return await new Promise<number>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (value: number, result: EpochProbeNodeResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts.onNodeProbed?.(node, result);
        resolve(value);
      };
      timer = setTimeout(() => {
        settle(localEpoch, {
          reachable: false,
          epoch: null,
          detail: "unreachable (epoch probe deadline)",
        });
      }, remainingMs);
      void (async () => {
        try {
          const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, row.id);
          if (settled) return;
          const res = await execSshWithMgmtTunnelFallback(opts.sshExec, conn, {
            remoteScript: READ_OWNER_SCRIPT,
            timeoutMs: Math.min(8_000, remainingMs),
            readyTimeoutMs: Math.min(8_000, remainingMs),
            maxAttempts: 2,
          });
          if (settled) return;
          if (res.code !== 0) {
            settle(localEpoch, {
              reachable: false,
              epoch: null,
              detail: `ssh exit ${res.code}`,
            });
            return;
          }
          const owner = parseOwnerJson(res.stdout);
          const epoch = owner?.epoch ?? null;
          settle(epoch ?? localEpoch, {
            reachable: true,
            epoch,
            detail: epoch != null ? `epoch=${epoch}` : "no owner stamp",
          });
        } catch (e) {
          if (settled) return;
          const detail = e instanceof Error ? e.message : String(e);
          settle(localEpoch, { reachable: false, epoch: null, detail });
        }
      })();
    });
  };

  const probes = rows.map((row) => probeOne(row));
  const epochs = await Promise.all(probes);
  for (const e of epochs) {
    if (e > maxEpoch) maxEpoch = e;
  }
  return maxEpoch;
}