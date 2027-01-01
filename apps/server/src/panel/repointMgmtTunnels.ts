import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_MGMT_REALITY_PORT,
  ensureMgmtTunnelPanelSettings,
  getProfileMgmtTunnel,
  listEnabledMgmtTunnelsWithSshPort,
  updateMgmtTunnelPanelDefaults,
  updateEnabledMgmtTunnelPanelHosts,
  type ProfileMgmtTunnelRow,
} from "../vpn/mgmtTunnelDb";
import {
  renderMgmtBridgeRepointScheduleScript,
  renderMgmtBridgeXrayConfig,
  renderWriteRepointAckScript,
} from "../vpn/mgmtTunnelConfig";
import { resolvePanelCdnPathForOps } from "../vpn/mgmtTunnelCdnPath";
import { formatMgmtNginxPromotionWarning } from "../nginx/vpnManagerNginx";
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
import {
  createTunnelExec,
  REPOINT_ACK_POLL_MS,
  REPOINT_BANNER_WAIT_MS,
  type TunnelExecFn,
  type TunnelNodeCredentials,
  storedPlaintextFromCredential,
} from "./tunnelLocalRepointSsh";

export type RepointMgmtTunnelResult = {
  /** False when portal/nginx prerequisites failed (not per-tunnel bridge issues). */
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
    credential: ssh.credential,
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

export function renderRemoteSshBannerWaitScript(localPort: number, deadlineSec = 60): string {
  return `set -euo pipefail
PORT=${localPort}
DEADLINE=$(( $(date +%s) + ${deadlineSec} ))
line=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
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

export function renderReadRepointStatusScript(repointId: string): string {
  const safeId = repointId.replace(/[^a-zA-Z0-9_-]/g, "") || "repoint";
  const statusFile = `/etc/vpn-manager-mgmt/repoint-${safeId}.status`;
  return `set -euo pipefail
if [ -f '${statusFile.replace(/'/g, `'\\''`)}' ]; then
  cat '${statusFile.replace(/'/g, `'\\''`)}'
fi`;
}

async function pollBridgeRepointStatusViaTunnel(
  tunnelExec: TunnelExecFn,
  repointId: string,
  timeoutMs = REPOINT_ACK_POLL_MS,
): Promise<{ ok: boolean; detail: string }> {
  const deadline = Date.now() + timeoutMs;
  const script = renderReadRepointStatusScript(repointId);
  while (Date.now() < deadline) {
    try {
      const res = await tunnelExec(script, 25_000);
      const out = res.stdout.trim();
      if (out.includes("BRIDGE_REPOINT_OK")) {
        return { ok: true, detail: "bridge repointed" };
      }
      const failLine = out.split("\n").find((line) => line.startsWith("BRIDGE_REPOINT_FAIL="));
      if (failLine) {
        return { ok: false, detail: failLine };
      }
    } catch {
      /* transient tunnel ssh */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, detail: "BRIDGE_REPOINT_FAIL=ack_timeout" };
}

async function pollBridgeRepointStatusOnManagedNode(
  deps: PanelTransferDeps,
  db: Database,
  profileId: number,
  masterKey: Uint8Array,
  repointId: string,
  timeoutMs: number,
): Promise<{ ok: boolean; detail: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const conn = await resolveProfileSshConnection(db, masterKey, profileId);
      const res = await execSshWithMgmtTunnelFallback(deps.sshExec, conn, {
        remoteScript: renderReadRepointStatusScript(repointId),
        timeoutMs: 20_000,
      });
      const out = res.stdout.trim();
      if (out.includes("BRIDGE_REPOINT_OK")) {
        return { ok: true, detail: "bridge repointed" };
      }
      const failLine = out.split("\n").find((line) => line.startsWith("BRIDGE_REPOINT_FAIL="));
      if (failLine) {
        return { ok: false, detail: failLine };
      }
    } catch {
      /* node may be unreachable while bridge restores */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, detail: "BRIDGE_REPOINT_FAIL=status_poll_timeout" };
}

async function waitForBannerOnPrimary(
  deps: PanelTransferDeps,
  localPort: number,
  opts: {
    runPortalLocally?: boolean;
    primarySsh?: ProfileSshTarget;
    bannerProbe?: LocalPortProbeFn;
  },
): Promise<boolean> {
  if (opts.runPortalLocally) {
    const probe = opts.bannerProbe ?? defaultProbeLocalPort;
    return waitForLocalSshBanner(probe, localPort, REPOINT_BANNER_WAIT_MS);
  }
  if (!opts.primarySsh) return false;
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, opts.primarySsh, {
    remoteScript: renderRemoteSshBannerWaitScript(
      localPort,
      Math.ceil(REPOINT_BANNER_WAIT_MS / 1000),
    ),
    timeoutMs: REPOINT_BANNER_WAIT_MS + 15_000,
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

export async function repointMgmtTunnels(opts: {
  db: Database;
  deps: PanelTransferDeps;
  masterKey: Uint8Array;
  newPanelHost: string;
  primarySsh?: ProfileSshTarget;
  primaryProfileId?: number;
  steps?: TransferStepLog[];
  onStepRecorded?: (step: TransferStepLog) => void;
  runPortalLocally?: boolean;
  /** After cutover, portal apply failure is recorded as warning only (ok may still be false). */
  cutoverAlreadySucceeded?: boolean;
  /** Test hook: override SSH banner probe on new primary. */
  bannerProbe?: LocalPortProbeFn;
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
  let portalOk = true;
  const localExecForPortal = (): PortalLocalExecFn | undefined => {
    if (!opts.runPortalLocally) return undefined;
    return async (script: string) => {
      const res = await opts.deps.localExec({
        cmd: ["bash", "-euo", "pipefail", "-c", script],
        timeoutMs: 600_000,
      });
      return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    };
  };

  const repointStep = (
    step: string,
    status: TransferStepLog["status"],
    detail: string,
    started: number,
    node?: { profileId: number; label: string },
  ) => {
    if (!opts.steps) return;
    recordTransferStep(opts.steps, step, status, detail, started, opts.onStepRecorded, node);
  };

  let stepT = Date.now();
  if (opts.runPortalLocally) {
    repointStep("portal_apply", "running", "Applying management portal locally", stepT);
    const portal = await applyMgmtTunnelPortal({
      db: opts.db,
      masterKey: opts.masterKey,
      localExec: localExecForPortal(),
    });
    if (!portal.applied) {
      portalOk = false;
      const detail = portal.error ?? "portal apply failed";
      if (opts.cutoverAlreadySucceeded) {
        warnings.push(`Portal apply failed after cutover: ${detail}`);
        repointStep("portal_apply", "warning", detail, stepT);
      } else {
        repointStep("portal_apply", "fail", detail, stepT);
        return { ok: false, detail, perTunnel, warnings };
      }
    } else {
      repointStep("portal_apply", "ok", `${portal.activeTunnels} tunnel(s)`, stepT);
    }
  } else if (opts.primarySsh) {
    const xrayCopy = await copyXrayToTargetIfMissing(opts.deps, opts.primarySsh);
    if (!xrayCopy.ok) {
      portalOk = false;
      if (opts.cutoverAlreadySucceeded) {
        warnings.push(`xray copy: ${xrayCopy.detail}`);
      } else {
        return { ok: false, detail: xrayCopy.detail, perTunnel, warnings };
      }
    } else {
      repointStep("portal_apply", "running", "Applying management portal on primary", stepT);
      const portal = await applyMgmtTunnelPortal({
        db: opts.db,
        masterKey: opts.masterKey,
        localExec: sshLocalExec(opts.deps, opts.primarySsh),
      });
      if (!portal.applied) {
        portalOk = false;
        const detail = portal.error ?? "remote portal apply failed";
        if (opts.cutoverAlreadySucceeded) {
          warnings.push(`Portal apply failed after cutover: ${detail}`);
          repointStep("portal_apply", "warning", detail, stepT);
        } else {
          repointStep("portal_apply", "fail", detail, stepT);
          return { ok: false, detail, perTunnel, warnings };
        }
      } else {
        repointStep("portal_apply", "ok", `${portal.activeTunnels} tunnel(s)`, stepT);
      }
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
    stepT = Date.now();
    repointStep("cdn_nginx", "running", "Applying CDN nginx snippet", stepT);
    const cdnRow = enabled.find((t) => t.mode === "cdn-ws");
    const cdnPath = resolvePanelCdnPathForOps(opts.db);
    const originPort = cdnRow?.cdn_origin_port ?? panel.cdnOriginPort;
    const nginxRes = await applyMgmtTunnelCdnNginx({
      cdnPath,
      originPort,
      localExec: cdnLocalExec,
    });
    if (!nginxRes.nginxConfigured) {
      const msg = formatMgmtNginxPromotionWarning(nginxRes);
      warnings.push(msg);
      repointStep("cdn_nginx", "warning", msg, stepT);
    } else {
      repointStep("cdn_nginx", "ok", "nginx configured", stepT);
    }
    warnings.push("CDN WebSocket tunnels: point CDN origin to the new panel host.");
  }

  const tunnelRows = enabled.filter((t) => {
    if (opts.primaryProfileId != null && t.profile_id === opts.primaryProfileId) {
      return false;
    }
    const tunnelRow = getProfileMgmtTunnel(opts.db, t.profile_id);
    if (!tunnelRow || !tunnelRow.enabled) return false;
    if (t.mode === "cdn-ws") return false;
    return true;
  });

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
    }
  }

  async function repointOneTunnel(
    t: (typeof enabled)[number],
  ): Promise<RepointMgmtTunnelResult["perTunnel"][number]> {
    const profile = opts.db
      .query<{ id: number; label: string }, [number]>(
        `SELECT id, label FROM vpn_profiles WHERE id = ?`,
      )
      .get(t.profile_id);
    const label = profile?.label ?? `profile-${t.profile_id}`;
    const node = { profileId: t.profile_id, label };
    const tunnelRow = getProfileMgmtTunnel(opts.db, t.profile_id)!;

    try {
      const scheduleConn = await resolveProfileSshConnection(opts.db, opts.masterKey, t.profile_id);
      const nodeCreds: TunnelNodeCredentials = {
        user: scheduleConn.user,
        password: storedPlaintextFromCredential(scheduleConn.credential),
      };
      const localPort = t.local_port;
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

      let scheduleRes: { code: number; stdout: string; stderr: string } | null = null;
      let lastScheduleErr = "";
      const scheduleT = Date.now();
      repointStep("tunnel_repoint_scheduling", "running", repointId, scheduleT, node);
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          scheduleRes = await execSshWithMgmtTunnelFallback(opts.deps.sshExec, scheduleConn, {
            remoteScript: scheduleScript,
            timeoutMs: 30_000,
            readyTimeoutMs: 10_000,
            maxAttempts: 1,
          });
          break;
        } catch (e) {
          lastScheduleErr = e instanceof Error ? e.message : String(e);
          repointStep(
            "tunnel_repoint_scheduling",
            attempt < 2 ? "warning" : "fail",
            `attempt ${attempt}: ${lastScheduleErr}`,
            scheduleT,
            node,
          );
        }
      }
      if (!scheduleRes) {
        return {
          profileId: t.profile_id,
          label,
          ok: false,
          detail: lastScheduleErr || "bridge repoint schedule failed",
        };
      }

      const parsed = parseRepointSchedule(scheduleRes.stdout);
      if (parsed.skipped) {
        repointStep("tunnel_repoint_scheduled", "skipped", parsed.skipped, scheduleT, node);
        warnings.push(`${label}: ${parsed.skipped}`);
        return {
          profileId: t.profile_id,
          label,
          ok: true,
          detail: parsed.skipped,
        };
      }
      if (!parsed.scheduled || scheduleRes.code !== 0) {
        const detail = scheduleRes.stderr || scheduleRes.stdout.slice(0, 300);
        repointStep("tunnel_repoint_scheduled", "fail", detail || "schedule failed", scheduleT, node);
        return {
          profileId: t.profile_id,
          label,
          ok: false,
          detail: detail || "bridge repoint schedule failed",
        };
      }

      repointStep("tunnel_repoint_scheduled", "ok", parsed.repointId ?? repointId, scheduleT, node);
      const scheduledId = parsed.repointId!;

      const bannerT = Date.now();
      repointStep("tunnel_repoint_waiting_banner", "running", `local_port=${localPort}`, bannerT, node);
      const bannerDeadline = bannerT + REPOINT_BANNER_WAIT_MS;
      let bannerOk = false;
      while (Date.now() < bannerDeadline) {
        bannerOk = await waitForBannerOnPrimary(opts.deps, localPort, {
          runPortalLocally: opts.runPortalLocally,
          primarySsh: opts.primarySsh,
          bannerProbe: opts.bannerProbe,
        });
        if (bannerOk) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!bannerOk) {
        const restored = await pollBridgeRepointStatusOnManagedNode(
          opts.deps,
          opts.db,
          t.profile_id,
          opts.masterKey,
          scheduledId,
          REPOINT_ACK_POLL_MS,
        );
        const loc = `host=${dialHost} port=${dialPort} local_port=${localPort}`;
        const detail =
          restored.detail.startsWith("BRIDGE_REPOINT_FAIL")
            ? restored.detail.includes("host=")
              ? restored.detail
              : `${restored.detail} ${loc}`
            : `BRIDGE_REPOINT_FAIL=no_ssh_banner ${loc}`;
        repointStep("tunnel_repoint_waiting_banner", "fail", detail, bannerT, node);
        repointStep("tunnel_repoint_done", "fail", detail, bannerT, node);
        return { profileId: t.profile_id, label, ok: false, detail };
      }
      repointStep("tunnel_repoint_waiting_banner", "ok", "SSH banner seen", bannerT, node);

      const tunnelExec = createTunnelExec({
        runPortalLocally: !!opts.runPortalLocally,
        sshExec: opts.deps.sshExec,
        primarySsh: opts.primarySsh,
        tunnelLocalPort: localPort,
        creds: nodeCreds,
      });

      const ackT = Date.now();
      repointStep("tunnel_repoint_ack", "running", scheduledId, ackT, node);
      const ackRes = await tunnelExec(renderWriteRepointAckScript(scheduledId), 30_000);
      if (ackRes.code !== 0 || !ackRes.stdout.includes("REPOINT_ACK_OK")) {
        const detail = `BRIDGE_REPOINT_FAIL=ack_write host=${dialHost} port=${dialPort} local_port=${localPort}`;
        repointStep("tunnel_repoint_ack", "fail", detail, ackT, node);
        repointStep("tunnel_repoint_done", "fail", detail, ackT, node);
        return { profileId: t.profile_id, label, ok: false, detail };
      }
      repointStep("tunnel_repoint_ack", "ok", "ack written", ackT, node);

      const doneT = Date.now();
      const repointStatus = await pollBridgeRepointStatusViaTunnel(tunnelExec, scheduledId);
      repointStep(
        "tunnel_repoint_done",
        repointStatus.ok ? "ok" : "fail",
        repointStatus.detail || locSummary(dialHost, dialPort, localPort),
        doneT,
        node,
      );
      return {
        profileId: t.profile_id,
        label,
        ok: repointStatus.ok,
        detail: repointStatus.detail || `host=${dialHost} port=${dialPort} local_port=${localPort}`,
      };
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      repointStep("tunnel_repoint_done", "fail", detail, Date.now(), node);
      return { profileId: t.profile_id, label, ok: false, detail };
    }
  }

  function locSummary(host: string, port: number, localPort: number): string {
    return `host=${host} port=${port} local_port=${localPort}`;
  }

  const concurrentResults = await Promise.all(
    [...tunnelRows].map((row) => repointOneTunnel(row)),
  );
  concurrentResults.sort((a, b) => a.profileId - b.profileId);
  perTunnel.push(...concurrentResults);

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
    ok: portalOk,
    detail:
      failed.length === 0
        ? `Repointed ${perTunnel.length} tunnel(s)`
        : `Partial: ${failed.map((f) => `${f.label}: ${f.detail}`).join("; ")}`,
    perTunnel,
    warnings,
  };
}

export function repointFullySucceeded(result: RepointMgmtTunnelResult): boolean {
  return result.ok && result.perTunnel.every((p) => p.ok);
}