import type { Database } from "bun:sqlite";
import { readPanelIdentityFile, PANEL_IDENTITY_PATH } from "./panelIdentity";
import { resolveProfileSshConnection } from "./profileSshConn";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";

export type LocalProfileLookupDeps = {
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  localExec: (args: {
    cmd: string[];
    timeoutMs?: number;
  }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** SSH probe timeout per profile when matching machine-id (default 8s). */
  machineIdProbeTimeoutMs?: number;
  panelIdentityPath?: string;
};

async function remoteMachineId(
  deps: LocalProfileLookupDeps,
  ssh: ProfileSshTarget,
  timeoutMs: number,
): Promise<string> {
  const { execSshWithMgmtTunnelFallback } = await import("../vpn/mgmtTunnelTransport");
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
    remoteScript: "cat /etc/machine-id 2>/dev/null || true",
    timeoutMs,
  });
  return res.stdout.trim();
}

export function profileIdForPanelHost(
  db: Database,
  host: string,
): number | null {
  const match = db
    .query<{ id: number }, [string, string]>(
      `SELECT id FROM vpn_profiles WHERE host = ? OR panel_hostname = ? LIMIT 1`,
    )
    .get(host, host);
  return match?.id ?? null;
}

/** Match local machine to a vpn_profiles row by host / panel_hostname vs local IPs only (no SSH). */
export async function findLocalProfileIdByHostIpOnly(
  db: Database,
  localExec: LocalProfileLookupDeps["localExec"],
): Promise<number | null> {
  const localIps = new Set<string>(["127.0.0.1"]);
  try {
    const ipRes = await localExec({ cmd: ["bash", "-c", "hostname -I"], timeoutMs: 5_000 });
    for (const ip of ipRes.stdout.trim().split(/\s+/)) {
      if (ip) localIps.add(ip);
    }
  } catch {
    /* ignore */
  }
  const profiles = db
    .query<{ id: number; host: string; panel_hostname: string }, []>(
      `SELECT id, host, panel_hostname FROM vpn_profiles`,
    )
    .all();
  for (const p of profiles) {
    if (p.host && localIps.has(p.host)) return p.id;
    if (p.panel_hostname && localIps.has(p.panel_hostname)) return p.id;
  }
  return null;
}

/** Match local machine to a vpn_profiles row (IP / machine-id only; not identity file or URL). */
export async function findLocalProfileIdByMachineOrIp(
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
    .query<{ id: number; host: string; panel_hostname: string }, []>(
      `SELECT id, host, panel_hostname FROM vpn_profiles`,
    )
    .all();
  for (const p of profiles) {
    if (p.host && localIps.has(p.host)) return p.id;
    if (p.panel_hostname && localIps.has(p.panel_hostname)) return p.id;
  }

  if (!localMachine) return null;
  const probeMs = deps.machineIdProbeTimeoutMs ?? 8_000;
  for (const p of profiles) {
    try {
      const ssh = await resolveProfileSshConnection(db, deps.masterKey, p.id);
      const remote = await remoteMachineId(deps, ssh, probeMs);
      if (remote === localMachine) return p.id;
    } catch {
      continue;
    }
  }

  return null;
}

/** Find which vpn_profiles row represents this panel machine. */
export async function findLocalPanelProfileId(
  db: Database,
  deps: LocalProfileLookupDeps,
): Promise<number | null> {
  const identity = await readPanelIdentityFile(deps.panelIdentityPath ?? PANEL_IDENTITY_PATH);
  if (identity?.profileId != null) return identity.profileId;
  return findLocalProfileIdByMachineOrIp(db, deps);
}

export function panelHostPortFromUrl(url: string): { host: string; port: number } {
  const u = new URL(url);
  const port = u.port
    ? Number(u.port)
    : u.protocol === "http:"
      ? 80
      : 443;
  return { host: u.hostname, port };
}