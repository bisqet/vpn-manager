import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_MGMT_CDN_PATH,
  ensureMgmtTunnelPanelSettings,
  getProfileMgmtTunnel,
  listEnabledMgmtTunnelsWithSshPort,
  updateMgmtTunnelPanelDefaults,
  updateEnabledMgmtTunnelPanelHosts,
  type ProfileMgmtTunnelRow,
} from "../vpn/mgmtTunnelDb";
import { normalizeCdnPath } from "../vpn/mgmtTunnelConfig";
import { renderMgmtBridgeBootstrapScript } from "../vpn/mgmtTunnelConfig";
import { applyMgmtTunnelCdnNginx } from "../vpn/mgmtTunnelNginxApply";
import {
  applyMgmtTunnelPortal,
  type LocalExecFn as PortalLocalExecFn,
} from "../vpn/mgmtTunnelPortalApply";
import type { PanelTransferDeps, TransferStepLog } from "./panelTransfer";
import { recordTransferStep } from "./panelTransfer";
import { resolveProfileSshConnection } from "./profileSshConn";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";

export type RepointMgmtTunnelResult = {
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

/** Exported for tests that execute the wrapper with bash. */
export function renderDetachedBridgeRestartScript(inlineScript: string): string {
  const b64 = Buffer.from(inlineScript, "utf8").toString("base64");
  const unitSuffix = Math.random().toString(36).slice(2, 10);
  const unitName = `vpnmgr-bridge-repoint-${unitSuffix}`;
  return `set -euo pipefail
BRIDGE_BACKUP=""
if [ -f /etc/vpn-manager-mgmt/bridge.json ]; then
  BRIDGE_BACKUP="/etc/vpn-manager-mgmt/bridge.json.repoint-bak-$(date +%s)"
  cp -a /etc/vpn-manager-mgmt/bridge.json "$BRIDGE_BACKUP"
fi
restore_bridge() {
  if [ -n "$BRIDGE_BACKUP" ] && [ -f "$BRIDGE_BACKUP" ]; then
    mv -f "$BRIDGE_BACKUP" /etc/vpn-manager-mgmt/bridge.json
    systemd-run --on-active=2s systemctl restart vpn-manager-mgmt-bridge.service 2>/dev/null || true
  fi
}
trap restore_bridge ERR
TMP=$(mktemp /tmp/vpnmgr-bridge-repoint.XXXXXX.sh)
echo '${b64}' | base64 -d > "$TMP"
chmod +x "$TMP"
# Apply config and validate without restarting (restart kills the SSH session).
sed -i '/^systemctl enable --now vpn-manager-mgmt-bridge\\.service$/d;/^systemctl restart vpn-manager-mgmt-bridge\\.service$/d' "$TMP"
bash "$TMP" </dev/null
systemd-run --unit="${unitName}" --on-active=3s bash -lc 'systemctl enable vpn-manager-mgmt-bridge.service 2>/dev/null || true; systemctl restart vpn-manager-mgmt-bridge.service'
for i in $(seq 1 45); do
  st=$(systemctl show -p ActiveState --value "${unitName}" 2>/dev/null || echo inactive)
  case "$st" in inactive|failed|dead) break ;; esac
  sleep 1
done
BRIDGE_ACTIVE=0
for i in $(seq 1 60); do
  if systemctl is-active --quiet vpn-manager-mgmt-bridge.service 2>/dev/null; then
    BRIDGE_ACTIVE=1
    break
  fi
  sleep 1
done
if [ "$BRIDGE_ACTIVE" -ne 1 ]; then
  systemctl status vpn-manager-mgmt-bridge.service --no-pager -n 5 2>&1 | tail -n 15 >&2 || true
  echo BRIDGE_REPOINT_FAIL=service_inactive >&2
  restore_bridge
  exit 1
fi
if command -v xray >/dev/null 2>&1 || [ -x /usr/local/bin/xray ]; then
  XRAY_BIN=$(command -v xray 2>/dev/null || echo /usr/local/bin/xray)
  if ! "$XRAY_BIN" run -test -c /etc/vpn-manager-mgmt/bridge.json >/dev/null 2>&1; then
    echo BRIDGE_REPOINT_FAIL=xray_test >&2
    restore_bridge
    exit 1
  fi
fi
trap - ERR
rm -f "$BRIDGE_BACKUP" "$TMP" 2>/dev/null || true
echo BRIDGE_REPOINT_OK`;
}

async function probeLocalPortal(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  port: number,
): Promise<boolean> {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
    remoteScript: `curl -s -o /dev/null -w "%{http_code}" --connect-timeout 2 http://127.0.0.1:${port}/ 2>/dev/null || echo 000`,
    timeoutMs: 15_000,
  });
  const code = res.stdout.trim().slice(-3);
  return code !== "000";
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
  if (opts.runPortalLocally) {
    const portal = await applyMgmtTunnelPortal({
      db: opts.db,
      masterKey: opts.masterKey,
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

  if (hasCdn && opts.primarySsh) {
    const cdnRow = enabled.find((t) => t.mode === "cdn-ws");
    const cdnPath = normalizeCdnPath(cdnRow?.cdn_path ?? DEFAULT_MGMT_CDN_PATH);
    const originPort = cdnRow?.cdn_origin_port ?? panel.cdnOriginPort;
    const nginxRes = await applyMgmtTunnelCdnNginx({
      cdnPath,
      originPort,
      localExec: sshLocalExec(opts.deps, opts.primarySsh),
    });
    if (!nginxRes.nginxConfigured) {
      warnings.push(nginxRes.nginxError ?? "mgmt nginx snippet apply had issues");
    } else {
      warnings.push("CDN WebSocket tunnels: point CDN origin to the new panel host.");
    }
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
    try {
      const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, t.profile_id);
      const script = renderMgmtBridgeBootstrapScript({
        tunnel: tunnelRow as ProfileMgmtTunnelRow,
        sshPort: t.ssh_port,
        panel,
      });
      const wrapped = renderDetachedBridgeRestartScript(script);
      const res = await execSshWithMgmtTunnelFallback(opts.deps.sshExec, conn, {
        remoteScript: wrapped,
        timeoutMs: 600_000,
      });
      const ok = res.code === 0 && res.stdout.includes("BRIDGE_REPOINT_OK");
      perTunnel.push({
        profileId: t.profile_id,
        label,
        ok,
        detail: ok ? "bridge repointed" : res.stderr || res.stdout.slice(0, 200),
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

  if (opts.primarySsh) {
    for (const t of enabled) {
      if (t.mode === "vless-reality") {
        const up = await probeLocalPortal(opts.deps, opts.primarySsh, panel.realityPort);
        if (!up) warnings.push(`Portal probe on :${panel.realityPort} did not respond`);
      }
    }
  }

  const failed = perTunnel.filter((p) => !p.ok);
  if (opts.steps) {
    recordTransferStep(
      opts.steps,
      "repoint_mgmt_tunnels",
      failed.length === 0 ? "ok" : "fail",
      failed.length === 0
        ? `${perTunnel.length}/${perTunnel.length} tunnels ok`
        : `${perTunnel.length - failed.length}/${perTunnel.length} tunnels; ${failed.map((f) => `${f.label}: ${f.detail}`).join("; ")}`,
      t0,
      opts.onStepRecorded,
    );
  }

  return {
    ok: failed.length === 0,
    detail:
      failed.length === 0
        ? `Repointed ${perTunnel.length} tunnel(s)`
        : `Failed: ${failed.map((f) => f.label).join(", ")}`,
    perTunnel,
    warnings,
  };
}