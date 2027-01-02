import { Database } from "bun:sqlite";
import type { Database as DatabaseType } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAppSettings, resolveEffectiveSubscriptionBaseUrl } from "../db/appSettings";
import { ipToSslipIo } from "../relay/chainLink";
import { normalizeWebBasePathSlug } from "../security/webBasePath";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import {
  getPanelControlPlane,
  isPrimaryPanel,
  promotePanelControlPlane,
  recordLastTransfer,
  setPanelRole,
  setStandbyMirrorConfig,
  setStandbySourceProfileId,
  setStandbyTargetProfile,
  sqlClearLastPromoteField,
} from "./controlPlaneDb";
import { stampOwnerOnReachableProfiles } from "./ownerFence";
import { readLocalLetsEncryptPems, installCopiedSubscriptionTlsOnTarget } from "./panelTlsCopy";
import { repointFullySucceeded, repointMgmtTunnels } from "./repointMgmtTunnels";
import {
  highestOwnerEpochOnReachableProfiles,
  panelIdentityPathFromDeps,
  resolveFormerPrimaryProfileId,
  resolveLocalPanelIdentity,
  tryResolveLocalPanelIdentity,
  writePanelIdentityFile,
  writePanelIdentityOnRemote,
} from "./panelIdentity";
import {
  listEnabledMgmtTunnelsWithSshPort,
  updateEnabledMgmtTunnelPanelHosts,
} from "../vpn/mgmtTunnelDb";
import { resolvePanelCdnPathForOps } from "../vpn/mgmtTunnelCdnPath";
import {
  MGMT_PORTAL_SERVICE_NAME,
  renderCdnNginxLocationSnippet,
} from "../vpn/mgmtTunnelConfig";
import { nginxListenSslStyleFromVersion } from "../nginx/vpnManagerNginx";
import { buildMgmtTunnelNginxSnippetFile } from "../vpn/mgmtTunnelNginxApply";
import {
  captureSourcePanelState,
  parseTargetControlPlaneRow,
  renderReadTargetControlPlaneScript,
  rollbackCutoverPreferSinglePrimary,
} from "./panelCutoverRollback";
import { renderWalSafeDbSwapScript } from "./panelDbSwap";
import { isValidPanelHostOverride } from "./panelHostOverride";
import {
  panelHostPortFromUrl,
} from "./panelLocalProfile";
import {
  buildRecommendedPanelUrl,
  getPersistedPrimaryPublicPanelUrl,
  setPrimaryPublicPanelUrl,
} from "./panelPublicUrl";
/** True when the target host has the read-only subcache unit running (not local primary state). */
export async function subscriptionCacheFallbackActiveOnTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
): Promise<boolean> {
  const script = `if [ -f /usr/local/lib/vpn-manager/subcache-server.py ]; then
  if systemctl is-active --quiet vpn-manager-subcache.service 2>/dev/null; then echo yes; else echo no; fi
else
  echo no
fi`;
  const res = await remoteExec(deps.sshExec, ssh, script, 30_000);
  return res.stdout.trim() === "yes";
}
import {
  MGMT_CDN_DEDICATED_VHOST_PATH,
  MGMT_TUNNEL_NGINX_SNIPPET_PATH,
  SUBSCRIPTION_NGINX_VHOST_PATH,
  panelPublicHealthCheckPath,
  panelPublicHealthCheckUrl,
  parseSubscriptionNginxHostname,
  renderMgmtCdnDedicatedNginxVhost,
  renderSubscriptionNginxVhost,
  renderTransactionalNginxApplyScript,
  shouldProvisionSubscriptionNginxVhost,
  type NginxFilePatch,
} from "./panelNginx";
import { sni443FrontOptsForProfile } from "../relay/sni443/frontAware";
import {
  missingToolIdsFromChecks,
  renderBootstrapDepsScript,
  renderOpenFirewallPortsScript,
  renderPanelNginxWithTls,
  renderResolvePanelTlsScript,
  renderReadRemoteStagedCommitScript,
  RELAY_RUNTIME_OPT_PRESERVED,
  renderStageCodeFromArchiveScript,
} from "./panelTransferScripts";
import { getVpnProfileRow, resolveProfileSshConnection } from "./profileSshConn";

export type PreflightCheckStatus = "ok" | "warn" | "fail";

export type PreflightCheck = {
  id: string;
  label: string;
  status: PreflightCheckStatus;
  detail: string;
};

export type ExistingPanelInfo = {
  detected: boolean;
  serviceActive: boolean | null;
  sqlitePresent: boolean;
  optDirPresent: boolean;
  remoteInstanceId: string | null;
  remoteRole: string | null;
  remoteEpoch: number | null;
};

export type PanelTransferPreflightResult = {
  ok: boolean;
  checks: PreflightCheck[];
  missingTools: string[];
  existingPanel: ExistingPanelInfo;
  recommendedPanelUrl: string;
  targetHost: string;
  targetPanelPort: number;
  warnings: string[];
  dnsReminders: string[];
};

export type TransferStepNodeRef = { profileId: number; label: string };

export type TransferStepLog = {
  step: string;
  status: "running" | "ok" | "skipped" | "fail" | "warning";
  detail: string;
  durationMs: number;
  at?: string;
  node?: TransferStepNodeRef;
};

export type LocalExecFn = (args: {
  cmd: string[];
  cwd?: string;
  timeoutMs?: number;
}) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export type CopyFileToRemoteFn = (args: {
  ssh: ProfileSshTarget;
  localPath: string;
  remotePath: string;
  mode?: number;
}) => Promise<void>;

export type PanelTransferDeps = {
  sshExec: SshExecFn;
  localExec: LocalExecFn;
  copyFileToRemote: CopyFileToRemoteFn;
  databasePath: string;
  masterKey: Uint8Array;
  localAppPort?: number;
  repoRoot?: string;
  /** Override for tests/dev when /etc/vpn-manager is not populated. */
  sourceConfigDir?: string;
  panelIdentityPath?: string;
  onStepRecorded?: (step: TransferStepLog) => void;
};

const DEFAULT_PANEL_PORT = 2053;
const DEFAULT_APP_PORT = 3000;

async function defaultLocalExec(args: {
  cmd: string[];
  cwd?: string;
  timeoutMs?: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args.cmd, {
    cwd: args.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeoutMs = args.timeoutMs ?? 120_000;
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

export function defaultPanelTransferDeps(
  partial: Pick<PanelTransferDeps, "sshExec" | "databasePath" | "masterKey"> &
    Partial<PanelTransferDeps>,
): PanelTransferDeps {
  const merged = {
    localExec: defaultLocalExec,
    copyFileToRemote: async () => {
      throw new Error("copyFileToRemote not configured");
    },
    localAppPort: Number(process.env.PORT ?? DEFAULT_APP_PORT),
    repoRoot: existsSync("/opt/vpn-manager/package.json")
      ? "/opt/vpn-manager"
      : resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."),
    ...partial,
  };
  if (!merged.panelIdentityPath && merged.sourceConfigDir) {
    merged.panelIdentityPath = panelIdentityPathFromDeps(merged);
  }
  return merged;
}

function resolveTargetPanelHost(
  profileHost: string,
  targetPanelHost?: string,
): string {
  const explicit = targetPanelHost?.trim();
  if (explicit) return explicit;
  return ipToSslipIo(profileHost);
}


async function remoteExec(
  sshExec: SshExecFn,
  ssh: ProfileSshTarget,
  remoteScript: string,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, ssh, { remoteScript, timeoutMs });
  return { exitCode: res.code, stdout: res.stdout, stderr: res.stderr };
}

function parseExistingPanelScript(panelPort: number, appPort: number): string {
  return `set -e
has_unit=0; has_sqlite=0; has_opt=0
test -f /etc/systemd/system/vpn-manager.service && has_unit=1 || true
test -f /var/lib/vpn-manager/vpn-manager.sqlite && has_sqlite=1 || true
test -d /opt/vpn-manager && has_opt=1 || true
svc=""
if [ "$has_unit" = 1 ]; then
  svc=$(systemctl is-active vpn-manager.service 2>/dev/null || echo unknown)
fi
inst=""; role=""; epoch=""
if [ "$has_sqlite" = 1 ] && command -v sqlite3 >/dev/null 2>&1; then
  line=$(sqlite3 /var/lib/vpn-manager/vpn-manager.sqlite "SELECT instance_id||'|'||role||'|'||epoch FROM panel_control_plane WHERE id=1" 2>/dev/null || true)
  if [ -n "$line" ]; then
    inst=$(echo "$line" | cut -d'|' -f1)
    role=$(echo "$line" | cut -d'|' -f2)
    epoch=$(echo "$line" | cut -d'|' -f3)
  fi
fi
echo "HAS_UNIT=$has_unit"
echo "HAS_SQLITE=$has_sqlite"
echo "HAS_OPT=$has_opt"
echo "SVC=$svc"
echo "REMOTE_INSTANCE=$inst"
echo "REMOTE_ROLE=$role"
echo "REMOTE_EPOCH=$epoch"
echo "PANEL_PORT=${panelPort}"
echo "APP_PORT=${appPort}"
`;
}

function parseKv(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

export async function runPanelTransferPreflight(
  db: DatabaseType,
  deps: PanelTransferDeps,
  opts: { targetProfileId: number; targetPanelHost?: string; targetPanelPort?: number },
): Promise<PanelTransferPreflightResult> {
  const profile = getVpnProfileRow(db, opts.targetProfileId);
  const checks: PreflightCheck[] = [];
  const warnings: string[] = [];
  const dnsReminders: string[] = [];

  if (!profile) {
    return {
      ok: false,
      checks: [{ id: "profile", label: "Target profile", status: "fail", detail: "Not found" }],
      missingTools: [],
      existingPanel: {
        detected: false,
        serviceActive: null,
        sqlitePresent: false,
        optDirPresent: false,
        remoteInstanceId: null,
        remoteRole: null,
        remoteEpoch: null,
      },
      recommendedPanelUrl: "",
      targetHost: "",
      targetPanelPort: opts.targetPanelPort ?? DEFAULT_PANEL_PORT,
      warnings,
      dnsReminders,
    };
  }

  const targetPanelPort = opts.targetPanelPort ?? DEFAULT_PANEL_PORT;
  const targetHost = resolveTargetPanelHost(profile.host, opts.targetPanelHost);
  if (opts.targetPanelPort != null) {
    const p = opts.targetPanelPort;
    if (!Number.isInteger(p) || p < 1 || p > 65_535) {
      checks.push({
        id: "target_panel_port",
        label: "Target panel port",
        status: "fail",
        detail: `Invalid panel port ${String(opts.targetPanelPort)}`,
      });
    } else {
      checks.push({
        id: "target_panel_port",
        label: "Target panel port",
        status: "ok",
        detail: String(p),
      });
    }
  }
  if (opts.targetPanelHost?.trim()) {
    const th = opts.targetPanelHost.trim();
    const hostOk = isValidPanelHostOverride(th);
    checks.push({
      id: "target_panel_host",
      label: "Target panel host override",
      status: hostOk ? "ok" : "fail",
      detail: hostOk ? th : "Invalid target panel host",
    });
  }
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const recommendedPanelUrl = buildRecommendedPanelUrl({
    panelHost: targetHost,
    panelPort: targetPanelPort,
    webBasePathSlug: slug,
  });

  let ssh: ProfileSshTarget;
  try {
    ssh = await resolveProfileSshConnection(db, deps.masterKey, opts.targetProfileId);
    const ping = await remoteExec(
      deps.sshExec,
      ssh,
      `set -e\nuname -sr\nwhoami`,
      30_000,
    );
    if (ping.exitCode !== 0) {
      const sshDetail =
        ping.stderr.trim() || `SSH command exited with code ${ping.exitCode}`;
      checks.push({
        id: "ssh",
        label: "SSH reachability",
        status: "fail",
        detail: sshDetail,
      });
      return {
        ok: false,
        checks,
        missingTools: [],
        existingPanel: {
          detected: false,
          serviceActive: null,
          sqlitePresent: false,
          optDirPresent: false,
          remoteInstanceId: null,
          remoteRole: null,
          remoteEpoch: null,
        },
        recommendedPanelUrl,
        targetHost,
        targetPanelPort,
        warnings,
        dnsReminders,
      };
    } else {
      const lines = ping.stdout.trim().split("\n");
      const who = lines[lines.length - 1]?.trim() ?? "";
      checks.push({
        id: "ssh",
        label: "SSH reachability",
        status: "ok",
        detail: ping.stdout.trim().replace(/\n/g, " · "),
      });
      if (who !== "root") {
        checks.push({
          id: "ssh_root",
          label: "SSH user is root",
          status: "fail",
          detail: `Remote user is ${who || "unknown"}; panel transfer requires root`,
        });
      } else {
        checks.push({
          id: "ssh_root",
          label: "SSH user is root",
          status: "ok",
          detail: "root",
        });
      }
      try {
        const remoteMid = await remoteExec(
          deps.sshExec,
          ssh,
          "cat /etc/machine-id 2>/dev/null || true",
          15_000,
        );
        const localMid = await deps.localExec({
          cmd: ["cat", "/etc/machine-id"],
          timeoutMs: 5_000,
        });
        const r = remoteMid.stdout.trim();
        const l = localMid.stdout.trim();
        if (r && l && r === l) {
          checks.push({
            id: "machine_id",
            label: "Distinct target machine",
            status: "fail",
            detail: "Target shares this panel's /etc/machine-id; transfer to self is not allowed",
          });
        } else {
          checks.push({
            id: "machine_id",
            label: "Distinct target machine",
            status: "ok",
            detail: "machine-id differs",
          });
        }
      } catch {
        checks.push({
          id: "machine_id",
          label: "Distinct target machine",
          status: "warn",
          detail: "Could not compare machine-id",
        });
      }
    }
  } catch (e) {
    checks.push({
      id: "ssh",
      label: "SSH reachability",
      status: "fail",
      detail: e instanceof Error ? e.message : String(e),
    });
    return {
      ok: false,
      checks,
      missingTools: [],
      existingPanel: {
        detected: false,
        serviceActive: null,
        sqlitePresent: false,
        optDirPresent: false,
        remoteInstanceId: null,
        remoteRole: null,
        remoteEpoch: null,
      },
      recommendedPanelUrl,
      targetHost,
      targetPanelPort,
      warnings,
      dnsReminders,
    };
  }

  const dfRes = await remoteExec(deps.sshExec, ssh, `df -Pm / | tail -n 1`, 30_000);
  if (dfRes.exitCode === 0) {
    const parts = dfRes.stdout.trim().split(/\s+/);
    const availMb = Number(parts[3]);
    if (Number.isFinite(availMb)) {
      if (availMb < 500) {
        checks.push({
          id: "disk",
          label: "Disk space on /",
          status: "fail",
          detail: `${availMb} MB available (need ≥ 500 MB)`,
        });
      } else if (availMb < 1500) {
        checks.push({
          id: "disk",
          label: "Disk space on /",
          status: "warn",
          detail: `${availMb} MB available (recommend ≥ 1500 MB)`,
        });
      } else {
        checks.push({
          id: "disk",
          label: "Disk space on /",
          status: "ok",
          detail: `${availMb} MB available`,
        });
      }
    }
  } else {
    checks.push({
      id: "disk",
      label: "Disk space on /",
      status: "warn",
      detail: "Could not read df output",
    });
  }

  const toolsScript = `command -v bun >/dev/null 2>&1 && echo BUN=1 || echo BUN=0
test -x /usr/local/bin/bun && echo BUN_LOCAL=1 || echo BUN_LOCAL=0
test -x /root/.bun/bin/bun && echo BUN_ROOT=1 || echo BUN_ROOT=0
command -v nginx >/dev/null 2>&1 && echo NGINX=1 || echo NGINX=0
command -v sqlite3 >/dev/null 2>&1 && echo SQLITE3=1 || echo SQLITE3=0
command -v git >/dev/null 2>&1 && echo GIT=1 || echo GIT=0
command -v systemctl >/dev/null 2>&1 && echo SYSTEMD=1 || echo SYSTEMD=0`;
  const toolsRes = await remoteExec(deps.sshExec, ssh, toolsScript, 30_000);
  const kvTools = parseKv(toolsRes.stdout);
  const bunOk =
    kvTools.BUN === "1" || kvTools.BUN_LOCAL === "1" || kvTools.BUN_ROOT === "1";
  checks.push({
    id: "bun",
    label: "bun runtime",
    status: bunOk ? "ok" : "warn",
    detail: bunOk ? "found" : "not installed — will auto-install during transfer",
  });
  for (const [id, label, key] of [
    ["nginx", "nginx", "NGINX"],
    ["sqlite3", "sqlite3", "SQLITE3"],
    ["git", "git", "GIT"],
  ] as const) {
    const found = kvTools[key] === "1";
    checks.push({
      id,
      label,
      status: found ? "ok" : "warn",
      detail: found ? "found" : "not installed — will auto-install during transfer",
    });
  }
  checks.push({
    id: "systemd",
    label: "systemctl",
    status: kvTools.SYSTEMD === "1" ? "ok" : "fail",
    detail: kvTools.SYSTEMD === "1" ? "found" : "missing",
  });

  const missingTools = missingToolIdsFromChecks(checks);

  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;
  const portScript = `ss -H -tlnp 2>/dev/null | awk '{print $1, $4, $6}'`;
  const portRes = await remoteExec(deps.sshExec, ssh, portScript, 30_000);
  const portLines = portRes.stdout.split("\n").filter(Boolean);
  const checkPort = (port: number, id: string, label: string) => {
    const portRe = new RegExp(`:${port}(?:$|\\s)`);
    const hit = portLines.find((l) => {
      const local = l.split(/\s+/)[1] ?? "";
      return portRe.test(local);
    });
    if (!hit) {
      checks.push({ id, label, status: "ok", detail: `port ${port} is free` });
      return;
    }
    const lowered = hit.toLowerCase();
    const allowed =
      lowered.includes("nginx") ||
      lowered.includes("vpn-manager") ||
      lowered.includes("bun") ||
      hit.includes("127.0.0.1");
    checks.push({
      id,
      label,
      status: allowed ? "warn" : "fail",
      detail: allowed
        ? `port ${port} in use (appears panel-related): ${hit.trim()}`
        : `port ${port} in use by unrelated service: ${hit.trim()}`,
    });
  };
  checkPort(targetPanelPort, "port_panel", `Panel port ${targetPanelPort}`);
  checkPort(appPort, "port_app", `App port ${appPort}`);

  const existingRes = await remoteExec(
    deps.sshExec,
    ssh,
    parseExistingPanelScript(targetPanelPort, appPort),
    60_000,
  );
  const kv = parseKv(existingRes.stdout);
  const existingPanel: ExistingPanelInfo = {
    detected:
      kv.HAS_UNIT === "1" || kv.HAS_SQLITE === "1" || kv.HAS_OPT === "1",
    serviceActive:
      kv.SVC === ""
        ? null
        : kv.SVC === "active"
          ? true
          : kv.SVC === "inactive" || kv.SVC === "failed"
            ? false
            : null,
    sqlitePresent: kv.HAS_SQLITE === "1",
    optDirPresent: kv.HAS_OPT === "1",
    remoteInstanceId: kv.REMOTE_INSTANCE || null,
    remoteRole: kv.REMOTE_ROLE || null,
    remoteEpoch: kv.REMOTE_EPOCH ? Number(kv.REMOTE_EPOCH) : null,
  };
  if (existingPanel.detected) {
    checks.push({
      id: "existing_panel",
      label: "Existing panel on target",
      status: "warn",
      detail: `Detected prior install (service=${kv.SVC || "n/a"}, epoch=${kv.REMOTE_EPOCH || "?"})`,
    });
  }

  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  if (effectiveSubscriptionBaseUrl.trim()) {
    dnsReminders.push(
      `Update the DNS A record for your subscription base URL (${effectiveSubscriptionBaseUrl}) to point at ${profile.host}.`,
    );
  }
  const tunnelCount = db
    .query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM vpn_profile_mgmt_tunnels WHERE enabled = 1 AND mode != 'none'`,
    )
    .get()?.c;
  if (tunnelCount && tunnelCount > 0) {
    dnsReminders.push(
      `${tunnelCount} enabled management reverse tunnel(s) may need portal or CDN origin updates after cutover.`,
    );
  }

  const ok =
    !checks.some((c) => c.status === "fail") &&
    checks.some((c) => c.id === "ssh" && c.status === "ok");

  return {
    ok,
    checks,
    missingTools,
    existingPanel,
    recommendedPanelUrl,
    targetHost,
    targetPanelPort,
    warnings,
    dnsReminders,
  };
}


export function buildMgmtTunnelPanelHostPatchSql(panelHost: string): string {
  const esc = panelHost.replace(/'/g, "''");
  return `UPDATE vpn_profile_mgmt_tunnels SET panel_host = '${esc}' WHERE enabled = 1 AND mode != 'none';
UPDATE mgmt_tunnel_panel_settings SET panel_host = '${esc}' WHERE id = 1;`;
}

export async function vacuumIntoSnapshot(
  db: DatabaseType,
  _sourcePath: string,
  destPath: string,
  patchSql?: string,
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  if (patchSql) {
    const patchDb = new Database(destPath);
    try {
      patchDb.exec(patchSql);
    } finally {
      patchDb.close();
    }
  }
}

export function recordTransferStep(
  steps: TransferStepLog[],
  step: string,
  status: TransferStepLog["status"],
  detail: string,
  started: number,
  onRecorded?: (step: TransferStepLog) => void,
  node?: TransferStepNodeRef,
) {
  const entry: TransferStepLog = {
    step,
    status,
    detail,
    durationMs: status === "running" ? 0 : Date.now() - started,
    at: new Date().toISOString(),
    ...(node ? { node } : {}),
  };
  steps.push(entry);
  onRecorded?.(entry);
}

export function logPanelPromoteStep(
  jobId: string,
  step: string,
  status: TransferStepLog["status"],
  detail: string,
  node?: TransferStepNodeRef,
) {
  const nodeLabel = node?.label ?? "-";
  const safe = detail.replace(/[\r\n]+/g, " ").slice(0, 400);
  console.log(`[panel-promote] ${jobId} ${step} ${status} ${nodeLabel} ${safe}`);
}

export async function syncEnvAndServiceToTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
): Promise<{ ok: boolean; detail: string }> {
  const configDir = deps.sourceConfigDir ?? "/etc/vpn-manager";
  const envLocal = `${configDir}/env`;
  const startLocal = `${configDir}/start.ts`;
  const unitLocal = `${deps.sourceConfigDir ? `${configDir}/vpn-manager.service` : "/etc/systemd/system/vpn-manager.service"}`;
  const syncPairs: { local: string; remote: string; mode: number }[] = [
    { local: envLocal, remote: "/etc/vpn-manager/env", mode: 0o600 },
    { local: startLocal, remote: "/etc/vpn-manager/start.ts", mode: 0o644 },
    { local: unitLocal, remote: "/etc/systemd/system/vpn-manager.service", mode: 0o644 },
  ];
  for (const req of syncPairs) {
    if (!existsSync(req.local)) {
      return { ok: false, detail: `Missing required source file ${req.local}` };
    }
  }
  let syncOk = true;
  let syncDetail = "";
  for (const pair of syncPairs) {
    try {
      await deps.copyFileToRemote({
        ssh,
        localPath: pair.local,
        remotePath: pair.remote,
        mode: pair.mode,
      });
    } catch (e) {
      syncOk = false;
      syncDetail += `${pair.local}: ${e instanceof Error ? e.message : String(e)}; `;
    }
  }
  return { ok: syncOk, detail: syncDetail || "synced" };
}

const STAGED_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function normalizeStagedCommitSha(raw: string): string {
  const sha = raw.trim();
  if (!STAGED_COMMIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid staged commit SHA (expected 40 hex chars): ${sha.slice(0, 20)}`);
  }
  return sha.toLowerCase();
}

export async function resolveLocalCommitSha(
  deps: PanelTransferDeps,
  repoRoot: string,
): Promise<string> {
  const gitDir = join(repoRoot, ".git");
  if (existsSync(gitDir)) {
    const commitRes = await deps.localExec({
      cmd: ["git", "rev-parse", "HEAD"],
      cwd: repoRoot,
      timeoutMs: 60_000,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(commitRes.stderr || "git rev-parse failed");
    }
    return normalizeStagedCommitSha(commitRes.stdout);
  }
  const markerPath = join(repoRoot, ".vpn-manager-staged-commit");
  if (existsSync(markerPath)) {
    const contents = await readFile(markerPath, "utf8");
    return normalizeStagedCommitSha(contents);
  }
  throw new Error(
    `Cannot resolve panel code revision: no .git and no .vpn-manager-staged-commit under ${repoRoot}`,
  );
}

const STAGE_ARCHIVE_TAR_EXCLUDES = [
  "node_modules",
  "./apps/web/dist",
  "./apps/server/data",
  "./data",
  "./reference",
  "./.superpowers",
  "./.worktrees",
  "./tools/xray",
  ".vpn-manager-staged-commit",
  ".env",
  ".env.*",
  ".DS_Store",
  "Thumbs.db",
  "*.sqlite",
  "*.sqlite-wal",
  "*.sqlite-shm",
  "*.sqlite-journal",
  "*.db",
  "*.db-wal",
  "*.db-shm",
  "*.db-journal",
  "*.tsbuildinfo",
  ".cursor/debug-*.log",
  ...RELAY_RUNTIME_OPT_PRESERVED.map((entry) => `./${entry}`),
];

export type RemotePanelCommitShaRead =
  | { ok: true; sha: string }
  | { ok: false; reason: "unavailable" }
  | { ok: false; reason: "transport"; detail: string };

export async function readRemotePanelCommitSha(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
): Promise<RemotePanelCommitShaRead> {
  const res = await remoteExec(
    deps.sshExec,
    ssh,
    renderReadRemoteStagedCommitScript(),
    30_000,
  );
  if (res.exitCode !== 0) {
    if (res.exitCode === 1 && !res.stderr.trim()) {
      return { ok: false, reason: "unavailable" };
    }
    const detail =
      res.stderr.trim() ||
      res.stdout.trim() ||
      `remote revision read exited ${res.exitCode}`;
    return { ok: false, reason: "transport", detail };
  }
  try {
    return { ok: true, sha: normalizeStagedCommitSha(res.stdout) };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export async function restagePanelCodeOnTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  repoRoot: string,
  opts?: { remoteArchiveBasename?: string },
): Promise<string> {
  const staged = await createStagedCommitArchive(deps, repoRoot);
  const base = opts?.remoteArchiveBasename ?? "vpn-manager-code";
  const remoteArchive = `/tmp/${base}-${Date.now()}.tar.gz`;
  try {
    await deps.copyFileToRemote({
      ssh,
      localPath: staged.localPath,
      remotePath: remoteArchive,
      mode: 0o600,
    });
    const stageRes = await remoteExec(
      deps.sshExec,
      ssh,
      renderStageCodeFromArchiveScript(remoteArchive, staged.commitSha),
      600_000,
    );
    if (stageRes.exitCode !== 0) {
      throw new Error(stageRes.stderr || stageRes.stdout || "restage failed");
    }
    return staged.commitSha;
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", staged.localPath], timeoutMs: 10_000 }).catch(() => {});
    await remoteExec(
      deps.sshExec,
      ssh,
      `rm -f '${remoteArchive.replace(/'/g, "'\\''")}' 2>/dev/null || true`,
      30_000,
    ).catch(() => undefined);
  }
}

export async function ensureRemotePanelCodeMatchesLocal(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  repoRoot: string,
  opts?: { remoteArchiveBasename?: string },
): Promise<{ localSha: string; restaged: boolean }> {
  const localSha = await resolveLocalCommitSha(deps, repoRoot);
  const remoteRead = await readRemotePanelCommitSha(deps, ssh);
  if (!remoteRead.ok) {
    if (remoteRead.reason === "transport") {
      throw new Error(`remote panel revision check failed: ${remoteRead.detail}`);
    }
    await restagePanelCodeOnTarget(deps, ssh, repoRoot, opts);
    return { localSha, restaged: true };
  }
  if (remoteRead.sha === localSha) {
    return { localSha, restaged: false };
  }
  await restagePanelCodeOnTarget(deps, ssh, repoRoot, opts);
  return { localSha, restaged: true };
}

export async function createStagedCommitArchive(
  deps: PanelTransferDeps,
  repoRoot: string,
): Promise<{ localPath: string; commitSha: string }> {
  const commitSha = await resolveLocalCommitSha(deps, repoRoot);
  const localPath = `/tmp/vpn-manager-code-${Date.now()}.tar.gz`;
  if (existsSync(join(repoRoot, ".git"))) {
    const archiveRes = await deps.localExec({
      cmd: ["git", "archive", "--format=tar.gz", "-o", localPath, "HEAD"],
      cwd: repoRoot,
      timeoutMs: 300_000,
    });
    if (archiveRes.exitCode !== 0) {
      throw new Error(archiveRes.stderr || "git archive failed");
    }
    return { localPath, commitSha };
  }
  const tarCmd = ["tar", "-czf", localPath, "-C", repoRoot];
  for (const ex of STAGE_ARCHIVE_TAR_EXCLUDES) {
    tarCmd.push(`--exclude=${ex}`);
  }
  tarCmd.push(".");
  const tarRes = await deps.localExec({ cmd: tarCmd, timeoutMs: 300_000 });
  if (tarRes.exitCode !== 0) {
    throw new Error(tarRes.stderr || tarRes.stdout || "tar archive failed");
  }
  return { localPath, commitSha };
}

export async function configurePanelNginxOnTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  input: {
    db: DatabaseType;
    entryProfileId: number;
    panelHost: string;
    panelPort: number;
    appPort: number;
    webBasePathSlug: string;
    subscriptionBaseUrl?: string;
  },
): Promise<
  | {
      ok: true;
      selfSignedTls: boolean;
      warnings: string[];
      dnsReminders: string[];
    }
  | { ok: false; detail: string }
> {
  const warnings: string[] = [];
  const dnsReminders: string[] = [];
  const sni443Front = sni443FrontOptsForProfile(input.db, input.entryProfileId);
  const includeMgmtTunnelSnippet = listEnabledMgmtTunnelsWithSshPort(input.db).some(
    (t) => t.mode === "cdn-ws",
  );
  const tlsRes = await remoteExec(
    deps.sshExec,
    ssh,
    renderResolvePanelTlsScript(input.panelHost),
    120_000,
  );
  if (tlsRes.exitCode !== 0) {
    return { ok: false, detail: tlsRes.stderr || tlsRes.stdout || "TLS resolution failed" };
  }
  const tlsKv = parseKv(tlsRes.stdout);
  const selfSignedTls = tlsKv.SSL_SELF_SIGNED === "1";
  if (selfSignedTls) {
    warnings.push(
      "Issued temporary self-signed TLS certificate until certbot/ACME provisions a trusted cert.",
    );
  }
  const nginxVerRes = await remoteExec(deps.sshExec, ssh, "nginx -v 2>&1 || true", 30_000);
  const listenSslStyle = nginxListenSslStyleFromVersion(
    `${nginxVerRes.stdout}\n${nginxVerRes.stderr}`,
  );
  const { vhostPath, vhost } = renderPanelNginxWithTls({
    panelHost: input.panelHost,
    panelPort: input.panelPort,
    appPort: input.appPort,
    webBasePathSlug: input.webBasePathSlug,
    sslCertPath: tlsKv.SSL_CERT ?? "",
    sslKeyPath: tlsKv.SSL_KEY ?? "",
    sni443Front,
    listenSslStyle,
  });
  const applyEntries: Array<{
    vhostPath: string;
    vhostContentB64: string;
    linkInSitesEnabled?: boolean;
  }> = [
    {
      vhostPath,
      vhostContentB64: Buffer.from(vhost, "utf8").toString("base64"),
      linkInSitesEnabled: true,
    },
  ];

  const subHost = parseSubscriptionNginxHostname(input.subscriptionBaseUrl ?? "");
  const subUrl = input.subscriptionBaseUrl?.trim() ?? "";
  let subscriptionVhostProvisioned = false;
  if (
    subHost &&
    shouldProvisionSubscriptionNginxVhost({
      subHost,
      panelHost: input.panelHost,
      panelPort: input.panelPort,
    })
  ) {
    subscriptionVhostProvisioned = true;
    let subTlsKv: Record<string, string> | null = null;
    let subSelfSigned = true;
    const localLe = await readLocalLetsEncryptPems(subHost);
    if (localLe) {
      const copied = await installCopiedSubscriptionTlsOnTarget(deps, ssh, subHost, localLe);
      if (copied.ok && copied.certPath && copied.keyPath) {
        subTlsKv = {
          SSL_CERT: copied.certPath,
          SSL_KEY: copied.keyPath,
          SSL_SELF_SIGNED: copied.trusted ? "0" : "1",
        };
        subSelfSigned = !copied.trusted;
        if (localLe.renewalWarning) warnings.push(localLe.renewalWarning);
      }
    }
    if (!subTlsKv) {
      const subTlsRes = await remoteExec(
        deps.sshExec,
        ssh,
        renderResolvePanelTlsScript(subHost),
        120_000,
      );
      if (subTlsRes.exitCode !== 0) {
        return {
          ok: false,
          detail: subTlsRes.stderr || subTlsRes.stdout || "Subscription TLS resolution failed",
        };
      }
      subTlsKv = parseKv(subTlsRes.stdout);
      subSelfSigned = subTlsKv.SSL_SELF_SIGNED === "1";
    }
    const subVhostPath = SUBSCRIPTION_NGINX_VHOST_PATH;
    const subcacheFallbackOnTarget = await subscriptionCacheFallbackActiveOnTarget(deps, ssh);
    const subVhost = renderSubscriptionNginxVhost({
      subHost,
      appPort: input.appPort,
      subscriptionCacheFallbackEnabled: subcacheFallbackOnTarget,
      sslCertPath: subTlsKv.SSL_CERT ?? "",
      sslKeyPath: subTlsKv.SSL_KEY ?? "",
      subscriptionBaseUrl: subUrl,
      includeMgmtTunnelSnippet,
      sni443Front,
      listenSslStyle,
    });
    applyEntries.push({
      vhostPath: subVhostPath,
      vhostContentB64: Buffer.from(subVhost, "utf8").toString("base64"),
      linkInSitesEnabled: false,
    });
    const subNote = subSelfSigned
      ? `Provisioned nginx vhost for subscription host ${subHost} on 443 (temporary self-signed TLS until DNS points here and certbot runs).`
      : `Provisioned nginx vhost for subscription host ${subHost} on 443 (existing Let's Encrypt cert).`;
    dnsReminders.push(subNote);
    if (subSelfSigned) {
      warnings.push(subNote);
    }
  }

  const nginxPatches: NginxFilePatch[] = applyEntries.map((e) => {
    const baseName = e.vhostPath.split("/").pop() ?? "vhost.conf";
    return {
      path: e.vhostPath,
      contentB64: e.vhostContentB64,
      mode: "644",
      ...(e.linkInSitesEnabled !== false
        ? { symlinkTarget: `/etc/nginx/sites-enabled/${baseName}` }
        : {}),
    };
  });

  if (includeMgmtTunnelSnippet) {
    const cdnRow = listEnabledMgmtTunnelsWithSshPort(input.db).find((t) => t.mode === "cdn-ws");
    const locationSnippet = renderCdnNginxLocationSnippet({
      cdnPath: resolvePanelCdnPathForOps(input.db),
      originPort: cdnRow?.cdn_origin_port ?? null,
    });
  const snippetBody = buildMgmtTunnelNginxSnippetFile(locationSnippet);
    nginxPatches.push({
      path: MGMT_TUNNEL_NGINX_SNIPPET_PATH,
      contentB64: Buffer.from(snippetBody, "utf8").toString("base64"),
      mode: "644",
    });
    if (!subscriptionVhostProvisioned) {
      const dedicated = renderMgmtCdnDedicatedNginxVhost({
        serverName: input.panelHost,
        sslCertPath: tlsKv.SSL_CERT ?? "",
        sslKeyPath: tlsKv.SSL_KEY ?? "",
        includeMgmtTunnelSnippet: true,
        sni443Front,
        listenSslStyle,
      });
      nginxPatches.push({
        path: MGMT_CDN_DEDICATED_VHOST_PATH,
        contentB64: Buffer.from(dedicated, "utf8").toString("base64"),
        mode: "644",
      });
      warnings.push(
        "Provisioned dedicated 443 vhost for CDN WebSocket management tunnel (no subscription vhost).",
      );
    }
  }

  const fwPorts = [
    input.panelPort,
    443,
    8443,
    80,
    ...parseSubscriptionNginxHostname(subUrl) ? [443, 8443] : [],
  ];
  const nginxApply = `${renderTransactionalNginxApplyScript(nginxPatches)}\n${renderOpenFirewallPortsScript(fwPorts)}`;
  const nginxRes = await remoteExec(deps.sshExec, ssh, nginxApply, 120_000);
  if (nginxRes.exitCode !== 0) {
    return {
      ok: false,
      detail:
        nginxRes.stderr || nginxRes.stdout || "nginx -t failed; transactional rollback attempted on target",
    };
  }
  return { ok: true, selfSignedTls, warnings, dnsReminders };
}

export async function verifyPanelHealthOnTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  appPort: number,
  webBasePathSlug: string,
): Promise<boolean> {
  const slug = normalizeWebBasePathSlug(webBasePathSlug);
  const enableScript = `set -e
mkdir -p /var/lib/vpn-manager
chmod 700 /var/lib/vpn-manager 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now vpn-manager.service
sleep 2
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${appPort}${panelPublicHealthCheckPath(slug)} || echo 000`;
  const enableRes = await remoteExec(deps.sshExec, ssh, enableScript, 120_000);
  const code = enableRes.stdout.trim().slice(-3);
  return code === "200" || code === "401";
}

export async function pushDbSnapshotToTarget(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  localSnapPath: string,
  opts: { appPort: number; webBasePathSlug: string },
): Promise<void> {
  const incomingPath = "/var/lib/vpn-manager/vpn-manager.sqlite.incoming";
  const cleanupIncoming = `rm -f '${incomingPath}' 2>/dev/null || true`;
  try {
    await deps.copyFileToRemote({
      ssh,
      localPath: localSnapPath,
      remotePath: incomingPath,
      mode: 0o600,
    });
    const swapScript = `set -e
mkdir -p /var/lib/vpn-manager
chmod 700 /var/lib/vpn-manager 2>/dev/null || true
${renderWalSafeDbSwapScript({ appPort: opts.appPort, webBasePathSlug: opts.webBasePathSlug })}`;
    const swapRes = await remoteExec(deps.sshExec, ssh, swapScript, 180_000);
    if (swapRes.exitCode !== 0 || !swapRes.stdout.includes("SWAP_OK")) {
      await remoteExec(deps.sshExec, ssh, cleanupIncoming, 30_000).catch(() => undefined);
      throw new Error(swapRes.stderr || swapRes.stdout || "DB swap failed");
    }
  } catch (e) {
    await remoteExec(deps.sshExec, ssh, cleanupIncoming, 30_000).catch(() => undefined);
    throw e;
  }
}

export type ExecutePanelTransferResult =
  | {
      ok: true;
      steps: TransferStepLog[];
      newPanelUrl: string;
      dnsReminders: string[];
      preflight: PanelTransferPreflightResult;
    }
  | {
      ok: false;
      code: "EXISTING_PANEL_DETECTED" | "PREFLIGHT_FAILED" | "STEP_FAILED";
      steps: TransferStepLog[];
      preflight: PanelTransferPreflightResult;
      detail?: string;
    };

export async function executePanelTransfer(
  db: DatabaseType,
  deps: PanelTransferDeps,
  opts: {
    targetProfileId: number;
    conflictStrategy?: "abort" | "backup_and_replace";
    targetPanelHost?: string;
    targetPanelPort?: number;
    retireSource?: boolean;
    deferRetireSource?: boolean;
    updateMgmtTunnels?: boolean;
    bootstrapMissingDeps?: boolean;
  },
): Promise<ExecutePanelTransferResult> {
  const steps: TransferStepLog[] = [];
  const recordStep = (
    s: TransferStepLog[],
    step: string,
    status: TransferStepLog["status"],
    detail: string,
    started: number,
  ) => recordTransferStep(s, step, status, detail, started, deps.onStepRecorded);
  if (!isPrimaryPanel(db)) {
    return {
      ok: false,
      code: "PREFLIGHT_FAILED",
      steps,
      preflight: await runPanelTransferPreflight(db, deps, opts),
      detail: "Panel transfer requires local role=primary",
    };
  }
  const preflight = await runPanelTransferPreflight(db, deps, opts);
  const bootstrapMissingDeps = opts.bootstrapMissingDeps !== false;

  if (preflight.existingPanel.detected && opts.conflictStrategy !== "backup_and_replace") {
    return {
      ok: false,
      code: "EXISTING_PANEL_DETECTED",
      steps,
      preflight,
      detail: "Target already has a panel install; choose backup_and_replace or abort",
    };
  }

  if (preflight.missingTools.length > 0 && !bootstrapMissingDeps) {
    return {
      ok: false,
      code: "PREFLIGHT_FAILED",
      steps,
      preflight,
      detail: `Missing tools on target: ${preflight.missingTools.join(", ")}`,
    };
  }

  if (!preflight.ok || preflight.checks.some((c) => c.status === "fail" && c.id !== "existing_panel")) {
    return { ok: false, code: "PREFLIGHT_FAILED", steps, preflight };
  }

  const ssh = await resolveProfileSshConnection(db, deps.masterKey, opts.targetProfileId);
  const nginxWarnings: string[] = [...preflight.warnings];
  const nginxDnsReminders: string[] = [...preflight.dnsReminders];
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;
  const newPanelUrl = preflight.recommendedPanelUrl;
  const localPlane = getPanelControlPlane(db);
  const targetInstanceId = preflight.existingPanel.remoteInstanceId ?? randomUUID();
  const identityPath = panelIdentityPathFromDeps(deps);
  const lookupDeps = {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec: (args: { cmd: string[]; timeoutMs?: number }) =>
      deps.localExec({ ...args, cmd: args.cmd }),
    panelIdentityPath: identityPath,
  };
  const localIdentity = await tryResolveLocalPanelIdentity(db, lookupDeps);
  const persistedUrl = getPersistedPrimaryPublicPanelUrl(db);
  const sourceProfileId = localIdentity?.profileId ?? null;
  if (localIdentity) {
    await writePanelIdentityFile(
      { panelUrl: localIdentity.panelUrl, profileId: sourceProfileId },
      identityPath,
    );
  } else if (persistedUrl) {
    await writePanelIdentityFile({ panelUrl: persistedUrl, profileId: sourceProfileId }, identityPath);
  }

  let t = Date.now();
  if (preflight.existingPanel.detected && opts.conflictStrategy === "backup_and_replace") {
    const ts = Date.now();
    const script = `set -e
systemctl stop vpn-manager.service 2>/dev/null || true
DB=/var/lib/vpn-manager/vpn-manager.sqlite
if [ -f "$DB" ]; then
  mv -f "$DB" /var/lib/vpn-manager/vpn-manager.sqlite.pre-transfer-${ts}.bak
  for ext in -wal -shm -journal; do
    if [ -f "$DB$ext" ]; then
      mv -f "$DB$ext" /var/lib/vpn-manager/vpn-manager.sqlite.pre-transfer-${ts}.bak$ext
    fi
  done
fi
echo BACKUP_OK`;
    const res = await remoteExec(deps.sshExec, ssh, script, 120_000);
    recordStep(
      steps,
      "backup_existing_target",
      res.exitCode === 0 ? "ok" : "fail",
      res.stdout.trim() || res.stderr.trim(),
      t,
    );
    if (res.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "backup_existing_target failed" };
    }
  } else {
    recordStep(steps, "backup_existing_target", "skipped", "No existing panel or strategy not set", t);
  }

  t = Date.now();
  if (preflight.missingTools.length > 0 && bootstrapMissingDeps) {
    const bootstrapScript = renderBootstrapDepsScript(preflight.missingTools);
    const bootstrapRes = await remoteExec(deps.sshExec, ssh, bootstrapScript, 600_000);
    recordStep(
      steps,
      "bootstrap_deps",
      bootstrapRes.exitCode === 0 ? "ok" : "fail",
      bootstrapRes.stdout.trim() || bootstrapRes.stderr.trim(),
      t,
    );
    if (bootstrapRes.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "bootstrap_deps failed" };
    }
  } else {
    recordStep(
      steps,
      "bootstrap_deps",
      "skipped",
      preflight.missingTools.length ? "bootstrap disabled" : "all tools present",
      t,
    );
  }

  t = Date.now();
  const repoRoot = deps.repoRoot ?? process.cwd();
  let archiveLocal = "";
  let remoteArchive = "";
  try {
    const staged = await createStagedCommitArchive(deps, repoRoot);
    archiveLocal = staged.localPath;
    remoteArchive = `/tmp/vpn-manager-code-${Date.now()}.tar.gz`;
    await deps.copyFileToRemote({
      ssh,
      localPath: archiveLocal,
      remotePath: remoteArchive,
      mode: 0o600,
    });
    const stageCodeScript = renderStageCodeFromArchiveScript(remoteArchive, staged.commitSha);
    const stageRes = await remoteExec(deps.sshExec, ssh, stageCodeScript, 600_000);
    recordStep(
      steps,
      "stage_code",
      stageRes.exitCode === 0 ? "ok" : "fail",
      stageRes.stdout.trim() || stageRes.stderr.trim(),
      t,
    );
    if (stageRes.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "stage_code failed" };
    }
  } catch (e) {
    recordStep(steps, "stage_code", "fail", e instanceof Error ? e.message : String(e), t);
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "stage_code failed" };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", archiveLocal], timeoutMs: 10_000 }).catch(() => {});
    if (remoteArchive) {
      await remoteExec(
        deps.sshExec,
        ssh,
        `rm -f '${remoteArchive.replace(/'/g, "'\\''")}' 2>/dev/null || true`,
        30_000,
      ).catch(() => {});
    }
  }

  t = Date.now();
  const sync = await syncEnvAndServiceToTarget(deps, ssh);
  recordStep(steps, "sync_env_and_service", sync.ok ? "ok" : "fail", sync.detail, t);
  if (!sync.ok) {
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "sync_env_and_service failed" };
  }

  t = Date.now();
  const nginx = await configurePanelNginxOnTarget(deps, ssh, {
    db,
    entryProfileId: opts.targetProfileId,
    panelHost: preflight.targetHost,
    panelPort: preflight.targetPanelPort,
    appPort,
    webBasePathSlug: slug,
    subscriptionBaseUrl: resolveEffectiveSubscriptionBaseUrl(db).effectiveSubscriptionBaseUrl,
  });
  if (!nginx.ok) {
    recordStep(steps, "configure_nginx", "fail", nginx.detail, t);
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: nginx.detail };
  }
  nginxWarnings.push(...nginx.warnings);
  nginxDnsReminders.push(...nginx.dnsReminders);
  if (nginx.selfSignedTls) {
    const panelTlsMsg =
      "Issued temporary self-signed TLS certificate until certbot/ACME provisions a trusted cert.";
    if (!nginxDnsReminders.includes(panelTlsMsg)) {
      nginxDnsReminders.push(panelTlsMsg);
    }
  }
  recordStep(steps, "configure_nginx", "ok", "nginx reloaded", t);

  t = Date.now();
  try {
    await writePanelIdentityOnRemote(deps, ssh, {
      panelUrl: newPanelUrl,
      profileId: opts.targetProfileId,
    });
    recordStep(steps, "write_panel_identity", "ok", "target panel-identity.json", t);
  } catch (e) {
    recordStep(
      steps,
      "write_panel_identity",
      "fail",
      e instanceof Error ? e.message : String(e),
      t,
    );
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "write_panel_identity failed" };
  }

  t = Date.now();
  const standbySnap = `/tmp/vpn-manager-standby-${Date.now()}.sqlite`;
  try {
    await vacuumIntoSnapshot(
      db,
      deps.databasePath,
      standbySnap,
      `UPDATE panel_control_plane SET role = 'standby', standby_target_profile_id = NULL, ${sqlClearLastPromoteField()} updated_at = datetime('now') WHERE id = 1;`,
    );
    await pushDbSnapshotToTarget(deps, ssh, standbySnap, { appPort, webBasePathSlug: slug });
  } catch (e) {
    recordStep(steps, "stage_db_and_verify", "fail", e instanceof Error ? e.message : String(e), t);
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "stage_db_and_verify failed" };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", standbySnap], timeoutMs: 10_000 }).catch(() => {});
  }
  recordStep(steps, "stage_db_and_verify", "ok", "db swapped and health ok", t);

  t = Date.now();
  const nextEpoch = localPlane.epoch + 1;
  const capturedSource = captureSourcePanelState(db);
  setPanelRole(db, {
    role: "standby",
    standbySourceUrl: newPanelUrl,
    lastFencedReason: null,
  });
  setStandbyTargetProfile(db, opts.targetProfileId);

  const cutoverSnap = `/tmp/vpn-manager-cutover-${Date.now()}.sqlite`;
  const escapedTargetUrl = newPanelUrl.replace(/'/g, "''");
  const patch = `UPDATE panel_control_plane SET
    role = 'primary',
    epoch = ${nextEpoch},
    instance_id = '${targetInstanceId.replace(/'/g, "''")}',
    primary_public_panel_url = '${escapedTargetUrl}',
    standby_source_url = NULL,
    standby_target_profile_id = NULL,
    standby_panel_url = NULL,
    standby_panel_host = NULL,
    standby_panel_port = NULL,
    standby_source_profile_id = NULL,
    ${sqlClearLastPromoteField()}
    updated_at = datetime('now')
  WHERE id = 1;
  ${buildMgmtTunnelPanelHostPatchSql(preflight.targetHost)}`;
  let cutoverOk = false;
  let cutoverDetail = "";
  try {
    await vacuumIntoSnapshot(db, deps.databasePath, cutoverSnap, patch);
    await pushDbSnapshotToTarget(deps, ssh, cutoverSnap, { appPort, webBasePathSlug: slug });
    const rowRes = await remoteExec(deps.sshExec, ssh, renderReadTargetControlPlaneScript(), 60_000);
    const row = parseTargetControlPlaneRow(rowRes.stdout);
    const origin = new URL(newPanelUrl).origin;
    const publicUrl = panelPublicHealthCheckUrl(newPanelUrl, slug);
    const publicCheck = await deps.localExec({
      cmd: [
        "bash",
        "-c",
        `curl -sk -o /dev/null -w "%{http_code}" -H "Origin: ${origin.replace(/"/g, '\\"')}" "${publicUrl.replace(/"/g, '\\"')}" || echo 000`,
      ],
      timeoutMs: 60_000,
    });
    const publicCode = (publicCheck.stdout ?? "").trim().slice(-3);
    const dbOk =
      row?.role === "primary" &&
      row.epoch === nextEpoch &&
      row.instanceId === targetInstanceId;
    const forceCutoverFail = process.env.VPN_MANAGER_PANEL_TRANSFER_FORCE_CUTOVER_FAIL === "1";
    const httpOk =
      !forceCutoverFail && (publicCode === "200" || publicCode === "401");
    cutoverOk = dbOk && httpOk;
    cutoverDetail = `epoch ${nextEpoch}, db=${dbOk}, public_https=${publicCode}`;
  } catch (e) {
    cutoverDetail = e instanceof Error ? e.message : String(e);
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", cutoverSnap], timeoutMs: 10_000 }).catch(() => {});
  }
  recordStep(steps, "atomic_cutover", cutoverOk ? "ok" : "fail", cutoverDetail, t);
  if (!cutoverOk) {
    await rollbackCutoverPreferSinglePrimary({
      db,
      deps,
      ssh,
      steps,
      captured: capturedSource,
      attemptedEpoch: nextEpoch,
      appPort,
      healthPath: panelPublicHealthCheckPath(slug),
      stepName: "rollback_source",
      neutralizeTarget: true,
      onStepRecorded: deps.onStepRecorded,
    });
    return { ok: false, code: "STEP_FAILED", steps, preflight, detail: "atomic_cutover failed" };
  }

  setPanelRole(db, {
    role: "standby",
    epoch: nextEpoch,
    standbySourceUrl: newPanelUrl,
    lastFencedReason: null,
  });

  const sourcePanelUrl = localIdentity?.panelUrl ?? persistedUrl;
  if (sourcePanelUrl) {
    try {
      setPrimaryPublicPanelUrl(db, sourcePanelUrl);
    } catch {
      /* ignore when URL not persistable */
    }
  }
  setStandbySourceProfileId(db, opts.targetProfileId);

  recordLastTransfer(db, {
    at: new Date().toISOString(),
    targetProfileId: opts.targetProfileId,
    targetHost: preflight.targetHost,
    newPanelUrl,
    previousEpoch: localPlane.epoch,
    newEpoch: nextEpoch,
    targetInstanceId,
  });

  t = Date.now();
  const stampResults = await stampOwnerOnReachableProfiles({
    db,
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    instanceId: targetInstanceId,
    epoch: nextEpoch,
  });
  const stamped = stampResults.filter((r) => r.ok).length;
  const stampPartial = stamped < stampResults.length;
  const stampStatus: TransferStepLog["status"] =
    stamped === stampResults.length ? "ok" : stamped > 0 ? "warning" : "fail";
  if (stampPartial) {
    nginxWarnings.push(
      `Owner stamp partial: ${stamped}/${stampResults.length} nodes updated; review unreachable hosts.`,
    );
  }
  recordStep(
    steps,
    "stamp_managed_nodes",
    stampStatus,
    `${stamped}/${stampResults.length} stamped${stampPartial ? " (partial)" : ""}`,
    t,
  );

  t = Date.now();
  if (opts.updateMgmtTunnels !== false) {
    const repoint = await repointMgmtTunnels({
      db,
      deps,
      masterKey: deps.masterKey,
      newPanelHost: preflight.targetHost,
      primarySsh: ssh,
      primaryProfileId: opts.targetProfileId,
      steps,
      onStepRecorded: deps.onStepRecorded,
      cutoverAlreadySucceeded: true,
    });
    nginxWarnings.push(...repoint.warnings);
    if (!repoint.ok) {
      nginxWarnings.push(`Management tunnel portal/repoint: ${repoint.detail}`);
    } else if (!repointFullySucceeded(repoint)) {
      nginxWarnings.push(`Management tunnel repoint incomplete: ${repoint.detail}`);
    }
    if (repointFullySucceeded(repoint)) {
      await deps
        .localExec({
          cmd: [
            "bash",
            "-c",
            `systemctl disable --now ${MGMT_PORTAL_SERVICE_NAME} 2>/dev/null || true`,
          ],
          timeoutMs: 15_000,
        })
        .catch(() => undefined);
    }
  } else {
    recordStep(steps, "repoint_mgmt_tunnels", "skipped", "disabled by request", t);
  }

  t = Date.now();
  const migratedTs = Date.now();
  const localBackup = `${deps.databasePath}.migrated-${migratedTs}.bak`;
  try {
    await vacuumIntoSnapshot(db, deps.databasePath, localBackup);
  } catch {
    /* best-effort */
  }
  if (opts.retireSource === false) {
    recordStep(steps, "retire_source", "skipped", "retireSource=false", t);
  } else if (opts.deferRetireSource) {
    recordStep(steps, "retire_source", "ok", "deferred until transfer job is polled", t);
  } else {
    const retireScript = `systemd-run --on-active=15s systemctl disable --now vpn-manager.service 2>/dev/null || echo SYSTEMD_RUN_UNAVAILABLE`;
    const retireRes = await deps.localExec({ cmd: ["bash", "-c", retireScript], timeoutMs: 30_000 });
    recordStep(
      steps,
      "retire_source",
      "ok",
      retireRes.stdout.includes("SYSTEMD_RUN_UNAVAILABLE")
        ? "Source left in standby; schedule stop unavailable on this host"
        : "Source standby; service stop scheduled",
      t,
    );
  }

  return {
    ok: true,
    steps,
    newPanelUrl,
    dnsReminders: nginxDnsReminders,
    preflight: { ...preflight, warnings: nginxWarnings, dnsReminders: nginxDnsReminders },
  };
}

export class PanelPromoteConflictError extends Error {
  readonly code: "ALREADY_PRIMARY" | "PANEL_TRANSFER_BUSY";
  constructor(code: "ALREADY_PRIMARY" | "PANEL_TRANSFER_BUSY", message: string) {
    super(message);
    this.code = code;
    this.name = "PanelPromoteConflictError";
  }
}

async function subscriptionDnsReminderForPromote(
  db: DatabaseType,
  panelHost: string,
): Promise<string | null> {
  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  const subHost = parseSubscriptionNginxHostname(effectiveSubscriptionBaseUrl);
  if (!subHost) return null;
  try {
    const [subRecords, panelRecords] = await Promise.all([
      lookup(subHost, { all: true }),
      lookup(panelHost, { all: true }).catch(() => [] as { address: string }[]),
    ]);
    const panelIps = new Set(panelRecords.map((r) => r.address));
    const matches = subRecords.some((r) => panelIps.has(r.address));
    if (!matches) {
      return `Update DNS for ${subHost} (subscription base URL) to point at the new panel (${panelHost}).`;
    }
  } catch {
    return `Update DNS for ${subHost} (subscription base URL) to point at the new panel (${panelHost}).`;
  }
  return null;
}

export async function promoteStandbyPanel(
  db: DatabaseType,
  deps: PanelTransferDeps,
  opts?: { instanceId?: string; jobId?: string },
) {
  const jobId = opts?.jobId ?? "local";
  const steps: TransferStepLog[] = [];
  const startedAll = Date.now();
  const record = (
    step: string,
    status: TransferStepLog["status"],
    detail: string,
    t0: number,
    node?: TransferStepNodeRef,
  ) => {
    logPanelPromoteStep(jobId, step, status, detail, node);
    recordTransferStep(steps, step, status, detail, t0, deps.onStepRecorded, node);
  };

  let t = Date.now();
  record("promote_started", "running", "Promotion started", t);
  record("promote_started", "ok", "Promotion started", t);

  if (isPrimaryPanel(db)) {
    throw new PanelPromoteConflictError("ALREADY_PRIMARY", "Panel is already primary");
  }
  const before = getPanelControlPlane(db);
  const identityPath = panelIdentityPathFromDeps(deps);
  t = Date.now();
  record("resolve_identity", "running", "Resolving local panel identity", t);
  const identity = await resolveLocalPanelIdentity(db, {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec: (args) => deps.localExec({ ...args, cmd: args.cmd }),
    panelIdentityPath: identityPath,
  });
  const localProfileId = identity.profileId;
  const panelHost = identity.panelHost;
  const formerPrimaryProfileId = resolveFormerPrimaryProfileId(db, before);
  record(
    "resolve_identity",
    "ok",
    `host=${panelHost} profile=${localProfileId ?? "none"}`,
    t,
  );

  t = Date.now();
  record("epoch_probe", "running", "Probing owner epochs on reachable nodes", t);
  const highestEpoch = await highestOwnerEpochOnReachableProfiles({
    db,
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    overallDeadlineMs: 15_000,
    onNodeProbed: (node, result) => {
      record(
        "epoch_probe",
        result.reachable ? "ok" : "warning",
        result.detail,
        t,
        node,
      );
    },
  });
  record("epoch_probe", "ok", `highest epoch ${highestEpoch}`, t);

  const nextEpoch = highestEpoch + 1;
  record("epoch_selected", "ok", `using epoch ${nextEpoch}`, Date.now());

  t = Date.now();
  record("db_promoted", "running", "Promoting control plane in database", t);
  const instanceId = opts?.instanceId ?? randomUUID();
  const row = promotePanelControlPlane(db, {
    instanceId,
    epoch: nextEpoch,
    selfProfileId: localProfileId,
  });
  updateEnabledMgmtTunnelPanelHosts(db, panelHost);
  setPrimaryPublicPanelUrl(db, identity.panelUrl);
  await writePanelIdentityFile(
    { panelUrl: identity.panelUrl, profileId: localProfileId },
    identityPath,
  );

  if (
    before.standby_source_url &&
    formerPrimaryProfileId != null &&
    formerPrimaryProfileId !== localProfileId
  ) {
    const { host, port } = panelHostPortFromUrl(before.standby_source_url);
    setStandbyMirrorConfig(db, {
      targetProfileId: formerPrimaryProfileId,
      panelUrl: before.standby_source_url,
      panelHost: host,
      panelPort: port,
    });
  }
  record("db_promoted", "ok", `instance ${row.instance_id}`, t);

  const warnings: string[] = [];
  const dnsReminders: string[] = [];
  const dnsNote = await subscriptionDnsReminderForPromote(db, panelHost);
  if (dnsNote) dnsReminders.push(dnsNote);

  const repoint = await repointMgmtTunnels({
    db,
    deps,
    masterKey: deps.masterKey,
    newPanelHost: panelHost,
    runPortalLocally: true,
    primaryProfileId: localProfileId ?? undefined,
    steps,
    onStepRecorded: deps.onStepRecorded,
    cutoverAlreadySucceeded: true,
  });
  warnings.push(...repoint.warnings);
  if (!repoint.ok) {
    warnings.push(repoint.detail);
  }

  t = Date.now();
  record("stamp_nodes", "running", "Stamping owner on reachable profiles", t);
  const stampResults = await stampOwnerOnReachableProfiles({
    db,
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    instanceId: row.instance_id,
    epoch: row.epoch,
    onNodeStamped: (node, result) => {
      record(
        "stamp_node",
        result.ok ? "ok" : "warning",
        result.detail,
        t,
        node,
      );
    },
  });
  const stampedOk = stampResults.filter((r) => r.ok).length;
  record(
    "stamp_nodes",
    stampedOk === stampResults.length ? "ok" : "warning",
    `${stampedOk}/${stampResults.length} stamped`,
    t,
  );

  if (
    formerPrimaryProfileId != null &&
    (localProfileId == null || formerPrimaryProfileId !== localProfileId)
  ) {
    t = Date.now();
    record("disable_former_portal", "running", `profile ${formerPrimaryProfileId}`, t);
    try {
      const formerSsh = await resolveProfileSshConnection(db, deps.masterKey, formerPrimaryProfileId);
      await execSshWithMgmtTunnelFallback(deps.sshExec, formerSsh, {
        remoteScript: `systemctl disable --now ${MGMT_PORTAL_SERVICE_NAME} 2>/dev/null || true`,
        timeoutMs: 15_000,
        readyTimeoutMs: 8_000,
        maxAttempts: 1,
      });
      record("disable_former_portal", "ok", "former portal service disabled", t);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      warnings.push(`disable former portal: ${detail}`);
      record("disable_former_portal", "warning", detail, t);
    }
  }

  const durationMs = Date.now() - startedAll;
  record("promote_finished", "ok", `completed in ${durationMs}ms`, startedAll);

  return {
    before,
    after: row,
    stampResults,
    repoint,
    steps,
    warnings,
    dnsReminders,
    durationMs,
  };
}
