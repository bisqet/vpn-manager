import type { Database } from "bun:sqlite";
import { readFile, rename, writeFile } from "node:fs/promises";
import { buildRecommendedPanelUrl } from "./panelPublicUrl";
import { getAppSettings } from "../db/appSettings";
import { normalizeWebBasePathSlug } from "../security/webBasePath";
import type { LocalProfileLookupDeps } from "./panelLocalProfile";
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
  if (dir) await mkdir(dir, { recursive: true, mode: 0o755 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(identity, null, 2)}\n`;
  await writeFile(tmp, body, { mode: 0o600 });
  await rename(tmp, path);
}

export function renderWritePanelIdentityRemoteScript(identity: PanelIdentityFile): string {
  const payload = JSON.stringify(identity);
  const escaped = payload.replace(/'/g, `'\\''`);
  return `set -euo pipefail
install -d -m 755 /etc/vpn-manager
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

async function localProfileIdByMachineOrIp(
  db: Database,
  deps: LocalProfileLookupDeps,
): Promise<number | null> {
  const localIdRes = await deps.localExec({ cmd: ["cat", "/etc/machine-id"], timeoutMs: 5_000 });
  const localMachine = localIdRes.stdout.trim();
  const localIps = new Set<string>(["127.0.0.1"]);
  try {
    const ipRes = await deps.localExec({ cmd: ["bash", "-c", "hostname -I"], timeoutMs: 5_000 });
    for (const ip of ipRes.stdout.trim().split(/\s+/)) {
      if (ip) localIps.add(ip);
    }
  } catch {
    /* ignore */
  }
  const profiles = db
    .query<{ id: number; host: string }, []>(`SELECT id, host FROM vpn_profiles`)
    .all();
  for (const p of profiles) {
    if (p.host && localIps.has(p.host)) return p.id;
  }
  if (!localMachine) return null;
  const probeMs = deps.machineIdProbeTimeoutMs ?? 8_000;
  for (const p of profiles) {
    try {
      const ssh = await resolveProfileSshConnection(db, deps.masterKey, p.id);
      const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
        remoteScript: "cat /etc/machine-id 2>/dev/null || true",
        timeoutMs: probeMs,
      });
      if (res.stdout.trim() === localMachine) return p.id;
    } catch {
      continue;
    }
  }
  return null;
}

export async function resolveLocalPanelIdentity(
  db: Database,
  deps: LocalProfileLookupDeps,
): Promise<ResolvedPanelIdentity> {
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);

  const fromFile = await readPanelIdentityFile(deps.panelIdentityPath ?? PANEL_IDENTITY_PATH);
  if (fromFile) {
    try {
      const u = new URL(fromFile.panelUrl);
      return {
        panelUrl: fromFile.panelUrl,
        panelHost: u.hostname,
        panelPort: u.port ? Number(u.port) : u.protocol === "http:" ? 80 : 443,
        profileId: fromFile.profileId,
      };
    } catch {
      /* fall through */
    }
  }

  const nginx = await readNginxPanelHostPort(deps.localExec);
  if (nginx) {
    const panelUrl = buildRecommendedPanelUrl({
      panelHost: nginx.host,
      panelPort: nginx.port,
      webBasePathSlug: slug,
    });
    const profileId = await localProfileIdByMachineOrIp(db, deps);
    return { panelUrl, panelHost: nginx.host, panelPort: nginx.port, profileId };
  }

  const profileId = await localProfileIdByMachineOrIp(db, deps);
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

  throw new Error(
    "Cannot resolve local panel identity: missing panel-identity.json, nginx vhost, and no local vpn_profiles row",
  );
}

const READ_OWNER_SCRIPT = `set -euo pipefail
if [ -f ${OWNER_JSON_PATH} ]; then
  cat ${OWNER_JSON_PATH}
else
  echo '{}'
fi
`;

export async function highestOwnerEpochOnReachableProfiles(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: import("../vpn/sshExec").SshExecFn;
}): Promise<number> {
  let maxEpoch = getPanelControlPlane(opts.db).epoch;
  const rows = opts.db.query<{ id: number }, []>(`SELECT id FROM vpn_profiles ORDER BY id`).all();
  for (const row of rows) {
    try {
      const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, row.id);
      const res = await execSshWithMgmtTunnelFallback(opts.sshExec, conn, {
        remoteScript: READ_OWNER_SCRIPT,
        timeoutMs: 30_000,
      });
      if (res.code !== 0) continue;
      const owner = parseOwnerJson(res.stdout);
      if (owner && owner.epoch > maxEpoch) maxEpoch = owner.epoch;
    } catch {
      continue;
    }
  }
  return maxEpoch;
}