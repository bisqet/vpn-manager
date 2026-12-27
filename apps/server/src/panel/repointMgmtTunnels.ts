import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_MGMT_CDN_PATH,
  DEFAULT_MGMT_REALITY_PORT,
  ensureMgmtTunnelPanelSettings,
  getProfileMgmtTunnel,
  listEnabledMgmtTunnelsWithSshPort,
  updateMgmtTunnelPanelDefaults,
  updateEnabledMgmtTunnelPanelHosts,
  type ProfileMgmtTunnelRow,
} from "../vpn/mgmtTunnelDb";
import {
  normalizeCdnPath,
  renderMgmtBridgeBootstrapScript,
  renderMgmtBridgeRepointScheduleScript,
  renderMgmtBridgeRepointStatusCleanupScript,
  renderMgmtBridgeXrayConfig,
} from "../vpn/mgmtTunnelConfig";
import { applyMgmtTunnelCdnNginx } from "../vpn/mgmtTunnelNginxApply";
import {
  applyMgmtTunnelPortal,
  type LocalExecFn as PortalLocalExecFn,
} from "../vpn/mgmtTunnelPortalApply";
import type { PanelTransferDeps, TransferStepLog } from "./panelTransfer";
import { recordTransferStep } from "./panelTransfer";
import { resolveProfileSshConnection } from "./profileSshConn";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import {
  defaultProbeLocalPort,
  execSshWithMgmtTunnelFallback,
  type LocalPortProbeFn,
} from "../vpn/mgmtTunnelTransport";

export type RepointMgmtTunnelResult = {
  /** False only when portal/nginx prerequisites failed (not per-tunnel bridge issues). */
  ok: boolean;
  detail: string;
  perTunnel: Array<{ profileId: number; label: string; ok: boolean; detail: string }>;
  warnings: string[];
};

function sshLocalExec(deps: PanelTransferDeps, ssh: ProfileSshTarget): PortalLocalExecFn {
  return async (script: string) => {
    const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
      remoteScript: script,
      timeoutMs: 600_000,
    });
    return { code: res.code, stdout: res.stdout, stderr: res.stderr };
  };
}

async function copyXrayToTargetIfMissing(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
): Promise<{ ok: boolean; detail: string }> {
  const probe = await deps.sshExec({
    host: ssh.host,
    port: ssh.port,
    user: ssh.user,
    password: ssh.password,
    remoteScript: `command -v xray >/dev/null 2>&1 || test -x /usr/local/bin/xray && echo HAS=1 || echo HAS=0`,
    timeoutMs: 30_000,
  });
  if (probe.stdout.includes("HAS=1")) {
    return { ok: true, detail: "xray present" };
  }
  const sourcePath = ["/usr/local/bin/xray", "/usr/bin/xray"].find((p) => existsSync(p));
  if (!sourcePath) {
    return { ok: true, detail: "xray not on source; target bootstrap may download" };
  }
  try {
    await readFile(sourcePath);
    await deps.copyFileToRemote({
      ssh,
      localPath: sourcePath,
      remotePath: "/usr/local/bin/xray",
      mode: 0o755,
    });
    return { ok: true, detail: `copied xray from ${sourcePath}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

export async function waitForLocalSshBanner(
  probe: LocalPortProbeFn,
  port: number,
  timeoutMs = 45_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe(port, 800)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export function renderRemoteSshBannerWaitScript(localPort: number, attempts = 25): string {
  return `set -euo pipefail
PORT=${localPort}
line=""
for i in $(seq 1 ${attempts}); do
  line=""
  if { exec 3<>/dev/tcp/127.0.0.1/$PORT; } 2>/dev/null; then
    IFS= read -r -t 2 -n 12 line <&3 || line=""
    exec 3<&-
    case "$line" in SSH-*) echo BANNER_OK; exit 0 ;; esac
  fi
  sleep 1
done
exit 1
`;
}

async function waitForTunnelBannerOnPrimary(
  deps: PanelTransferDeps,
  opts: { primarySsh?: ProfileSshTarget; runPortalLocally?: boolean; localPort: number },
): Promise<boolean> {
  if (opts.runPortalLocally) {
    return waitForLocalSshBanner(defaultProbeLocalPort, opts.localPort);
  }
  if (!opts.primarySsh) return false;
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, opts.primarySsh, {
    remoteScript: renderRemoteSshBannerWaitScript(opts.localPort),
    timeoutMs: 60_000,
  });
  return res.code === 0 && res.stdout.includes("BANNER_OK");
}

function parseRepointSchedule(stdout: string): {
  scheduled: boolean;
  skipped?: string;
  repointId?: string;
} {
  if (stdout.includes("BRIDGE_REPOINT_SKIP=not_installed")) {
    return { scheduled: false, skipped: "bridge not installed on node" };
  }
  const m = stdout.match(/BRIDGE_REPOINT_SCHEDULED repoint_id=([^\s]+)/);
  if (m) return { scheduled: true, repointId: m[1] };
  return { scheduled: false };
}

/** After a local portal xray restart, nodes must re-dial so reverse SSH inbounds bind again. */
export async function reapplyMgmtTunnelBridgesAfterPortalRestart(opts: {
  db: Database;
  deps: PanelTransferDeps;
  masterKey: Uint8Array;
}): Promise<void> {
  const enabled = listEnabledMgmtTunnelsWithSshPort(opts.db);
  if (enabled.length === 0) return;

  const panel = await ensureMgmtTunnelPanelSettings(opts.db, opts.masterKey);
  for (const t of enabled) {
    const tunnelRow = getProfileMgmtTunnel(opts.db, t.profile_id);
    if (!tunnelRow || tunnelRow.enabled !== 1 || tunnelRow.mode === "none") continue;

    const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, t.profile_id);
    const script = renderMgmtBridgeBootstrapScript({
      tunnel: tunnelRow as ProfileMgmtTunnelRow,
      sshPort: t.ssh_port,
      panel,
    });
    const res = await execSshWithMgmtTunnelFallback(opts.deps.sshExec, conn, {
      remoteScript: script,
      timeoutMs: 600_000,
    });
    if (res.code !== 0) {
      throw new Error(
        `mgmt bridge re-apply failed for profile #${t.profile_id}: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`,
      );
    }
  }
}

export async function repointMgmtTunnels(opts: {
  db: Database;
  deps: PanelTransferDeps;
  masterKey: Uint8Array;
  newPanelHost: string;
  /** SSH target for the new primary panel host (omit when promote runs portal locally). */
  primarySsh?: ProfileSshTarget;
  /** Profile id of the new primary VPN row (skip bridge push to self). */
  primaryProfileId?: number;
  steps?: TransferStepLog[];
  onStepRecorded?: (step: TransferStepLog) => void;
  /** When promoting, run portal on this machine instead of SSH target. */
  runPortalLocally?: boolean;
}): Promise<RepointMgmtTunnelResult> {
  const warnings: string[] = [];
  const perTunnel: RepointMgmtTunnelResult["perTunnel"] = [];
  updateMgmtTunnelPanelDefaults(opts.db, { panelHost: opts.newPanelHost });
  updateEnabledMgmtTunnelPanelHosts(opts.db, opts.newPanelHost);

  const enabled = listEnabledMgmtTunnelsWithSshPort(opts.db);
  if (enabled.length === 0) {
    return { ok: true, detail: "No enabled management tunnels", perTunnel, warnings };
  }

  const t0 = Date.now();
  const localExecForPortal = (): PortalLocalExecFn | undefined => {
    if (!opts.runPortalLocally) return undefined;
    return async (script: string) => {
      const res = await opts.deps.localExec({
        cmd: ["bash", "-c", script],
        timeoutMs: 600_000,
      });
      return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    };
  };

  if (opts.runPortalLocally) {
    const portal = await applyMgmtTunnelPortal({
      db: opts.db,
      masterKey: opts.masterKey,
      localExec: localExecForPortal(),
    });
    if (!portal.applied) {
      return {
        ok: false,
        detail: portal.error ?? "portal apply failed",
        perTunnel,
        warnings,
      };
    }
  } else if (opts.primarySsh) {
    const xrayCopy = await copyXrayToTargetIfMissing(opts.deps, opts.primarySsh);
    if (!xrayCopy.ok) {
      return { ok: false, detail: xrayCopy.detail, perTunnel, warnings };
    }
    const portal = await applyMgmtTunnelPortal({
      db: opts.db,
      masterKey: opts.masterKey,
      localExec: sshLocalExec(opts.deps, opts.primarySsh),
    });
    if (!portal.applied) {
      return {
        ok: false,
        detail: portal.error ?? "remote portal apply failed",
        perTunnel,
        warnings,
      };
    }
  }

  const panel = await ensureMgmtTunnelPanelSettings(opts.db, opts.masterKey);
  const hasCdn = enabled.some((t) => t.mode === "cdn-ws");

  const cdnLocalExec =
    opts.runPortalLocally && localExecForPortal()
      ? localExecForPortal()!
      : opts.primarySsh
        ? sshLocalExec(opts.deps, opts.primarySsh)
        : undefined;

  if (hasCdn && cdnLocalExec) {
    const cdnRow = enabled.find((t) => t.mode === "cdn-ws");
    const cdnPath = normalizeCdnPath(cdnRow?.cdn_path ?? DEFAULT_MGMT_CDN_PATH);
    const originPort = cdnRow?.cdn_origin_port ?? panel.cdnOriginPort;
    const nginxRes = await applyMgmtTunnelCdnNginx({
      cdnPath,
      originPort,
      localExec: cdnLocalExec,
    });
    if (!nginxRes.nginxConfigured) {
      warnings.push(nginxRes.nginxError ?? "mgmt nginx snippet apply had issues");
    }
    warnings.push("CDN WebSocket tunnels: point CDN origin to the new panel host.");
  }

  for (const t of enabled) {
    const profile = opts.db
      .query<{ id: number; label: string }, [number]>(
        `SELECT id, label FROM vpn_profiles WHERE id = ?`,
      )
      .get(t.profile_id);
    const label = profile?.label ?? `profile-${t.profile_id}`;
    if (opts.primaryProfileId != null && t.profile_id === opts.primaryProfileId) {
      perTunnel.push({
        profileId: t.profile_id,
        label,
        ok: true,
        detail: "target is new primary; bridge runs locally",
      });
      continue;
    }
    const tunnelRow = getProfileMgmtTunnel(opts.db, t.profile_id);
    if (!tunnelRow || !tunnelRow.enabled) continue;

    if (t.mode === "cdn-ws") {
      perTunnel.push({
        profileId: t.profile_id,
        label,
        ok: true,
        detail: "cdn-ws bridge unchanged (dials CDN); update CDN origin to new panel host",
      });
      continue;
    }

    try {
      const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, t.profile_id);
      const bridgeConfig = renderMgmtBridgeXrayConfig({
        tunnel: tunnelRow as ProfileMgmtTunnelRow,
        sshPort: t.ssh_port,
        panel,
      });
      const repointId = `p${t.profile_id}-${Date.now().toString(36)}`;
      const dialHost = (tunnelRow.panel_host || panel.panelHost || "").trim();
      const dialPort =
        tunnelRow.reality_port ?? panel.realityPort ?? DEFAULT_MGMT_REALITY_PORT;
      const scheduleScript = renderMgmtBridgeRepointScheduleScript({
        bridgeConfigJson: JSON.stringify(bridgeConfig, null, 2),
        repointId,
        panelDialHost: dialHost,
        panelDialPort: dialPort,
      });
      const scheduleRes = await execSshWithMgmtTunnelFallback(opts.deps.sshExec, conn, {
        remoteScript: scheduleScript,
        timeoutMs: 120_000,
      });
      const parsed = parseRepointSchedule(scheduleRes.stdout);
      if (parsed.skipped) {
        warnings.push(`${label}: ${parsed.skipped}`);
        perTunnel.push({
          profileId: t.profile_id,
          label,
          ok: false,
          detail: parsed.skipped,
        });
        continue;
      }
      if (!parsed.scheduled || scheduleRes.code !== 0) {
        const detail = scheduleRes.stderr || scheduleRes.stdout.slice(0, 300);
        perTunnel.push({
          profileId: t.profile_id,
          label,
          ok: false,
          detail: detail || "bridge repoint schedule failed",
        });
        continue;
      }

      const bannerOk = await waitForTunnelBannerOnPrimary(opts.deps, {
        primarySsh: opts.primarySsh,
        runPortalLocally: opts.runPortalLocally,
        localPort: tunnelRow.local_port,
      });
      if (!bannerOk) {
        perTunnel.push({
          profileId: t.profile_id,
          label,
          ok: false,
          detail: `SSH banner not seen on primary :${tunnelRow.local_port} within 45s`,
        });
        continue;
      }

      const cleanupScript = renderMgmtBridgeRepointStatusCleanupScript(
        parsed.repointId ?? repointId,
      );
      const statusRes = await execSshWithMgmtTunnelFallback(opts.deps.sshExec, conn, {
        remoteScript: cleanupScript,
        timeoutMs: 90_000,
      });
      const statusOk =
        statusRes.code === 0 && statusRes.stdout.includes("BRIDGE_REPOINT_OK");
      perTunnel.push({
        profileId: t.profile_id,
        label,
        ok: statusOk,
        detail: statusOk
          ? "bridge repointed"
          : statusRes.stdout.trim() || statusRes.stderr.slice(0, 200) || "repoint status check failed",
      });
    } catch (e) {
      perTunnel.push({
        profileId: t.profile_id,
        label,
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const failed = perTunnel.filter((p) => !p.ok);
  if (failed.length > 0) {
    warnings.push(
      `Management tunnel repoint issues: ${failed.map((f) => `${f.label}: ${f.detail}`).join("; ")}`,
    );
  }

  if (opts.steps) {
    const stepStatus: TransferStepLog["status"] =
      failed.length === 0 ? "ok" : "warning";
    recordTransferStep(
      opts.steps,
      "repoint_mgmt_tunnels",
      stepStatus,
      failed.length === 0
        ? `${perTunnel.length}/${perTunnel.length} tunnels ok`
        : `${perTunnel.length - failed.length}/${perTunnel.length} tunnels ok; ${failed.map((f) => `${f.label}: ${f.detail}`).join("; ")}`,
      t0,
      opts.onStepRecorded,
    );
  }

  return {
    ok: true,
    detail:
      failed.length === 0
        ? `Repointed ${perTunnel.length} tunnel(s)`
        : `Partial: ${failed.map((f) => f.label).join(", ")}`,
    perTunnel,
    warnings,
  };
}