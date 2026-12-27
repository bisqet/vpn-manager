import type { Database } from "bun:sqlite";
import { getPanelControlPlane, setPanelRole, type PanelRole } from "./controlPlaneDb";
import type { PanelTransferDeps, TransferStepLog } from "./panelTransfer";
import { recordTransferStep } from "./panelTransfer";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";

export type CapturedSourceState = {
  role: PanelRole;
  epoch: number;
  standbySourceUrl: string | null;
  lastFencedReason: string | null;
  standbyTargetProfileId: number | null;
};

export function captureSourcePanelState(db: Database): CapturedSourceState {
  const row = getPanelControlPlane(db);
  return {
    role: row.role,
    epoch: row.epoch,
    standbySourceUrl: row.standby_source_url,
    lastFencedReason: row.last_fenced_reason,
    standbyTargetProfileId: row.standby_target_profile_id,
  };
}

const NEUTRALIZE_TARGET_SCRIPT = (appPort: number, slugPrefix: string) => `set -e
systemctl stop vpn-manager.service 2>/dev/null || true
DB=/var/lib/vpn-manager/vpn-manager.sqlite
if [ -f "$DB" ] && command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB" "UPDATE panel_control_plane SET role='standby', updated_at=datetime('now') WHERE id=1;"
fi
systemctl start vpn-manager.service 2>/dev/null || true
sleep 1
role=$(sqlite3 "$DB" "SELECT role FROM panel_control_plane WHERE id=1" 2>/dev/null || echo unknown)
svc=$(systemctl is-active vpn-manager.service 2>/dev/null || echo unknown)
echo REMOTE_ROLE=$role
echo REMOTE_SVC=$svc
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${appPort}${slugPrefix}api/auth/me || echo 000
`;

export async function neutralizeTargetAsStandby(
  deps: Pick<PanelTransferDeps, "sshExec">,
  ssh: ProfileSshTarget,
  appPort: number,
  slugPrefix: string,
): Promise<{ ok: boolean; detail: string; remoteRole: string }> {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, {
    remoteScript: NEUTRALIZE_TARGET_SCRIPT(appPort, slugPrefix),
    timeoutMs: 120_000,
  });
  const lines = res.stdout.split("\n");
  const roleLine = lines.find((l) => l.startsWith("REMOTE_ROLE="));
  const svcLine = lines.find((l) => l.startsWith("REMOTE_SVC="));
  const remoteRole = roleLine?.split("=")[1]?.trim() ?? "unknown";
  const remoteSvc = svcLine?.split("=")[1]?.trim() ?? "unknown";
  const http = res.stdout.trim().slice(-3);
  const exitCode = res.code ?? (res as { exitCode?: number }).exitCode ?? 0;
  const httpOk = http === "200" || http === "401";
  const ok = exitCode === 0 && remoteRole === "standby" && remoteSvc === "active" && httpOk;
  return { ok, detail: `remote_role=${remoteRole} http=${http}`, remoteRole };
}

export async function rollbackCutoverPreferSinglePrimary(opts: {
  db: Database;
  deps: PanelTransferDeps;
  ssh: ProfileSshTarget;
  steps: TransferStepLog[];
  captured: CapturedSourceState;
  attemptedEpoch: number;
  appPort: number;
  slugPrefix: string;
  stepName: "rollback_source" | "rollback_primary";
  neutralizeTarget: boolean;
  onStepRecorded?: (step: TransferStepLog) => void;
}): Promise<{ restoredSource: boolean; detail: string }> {
  let neutralized = !opts.neutralizeTarget;
  let neutralDetail = "skipped";
  const t0 = Date.now();
  if (opts.neutralizeTarget) {
    try {
      const n = await neutralizeTargetAsStandby(
        opts.deps,
        opts.ssh,
        opts.appPort,
        opts.slugPrefix,
      );
      neutralized = n.ok;
      neutralDetail = n.detail;
    } catch (e) {
      neutralDetail = e instanceof Error ? e.message : String(e);
      neutralized = false;
    }
  }

  if (!neutralized) {
    recordTransferStep(
      opts.steps,
      opts.stepName,
      "fail",
      `Could not confirm target is no longer primary (${neutralDetail}). Keep source fenced; promote the intended primary manually.`,
      t0,
      opts.onStepRecorded,
    );
    return {
      restoredSource: false,
      detail: `Target neutralization failed: ${neutralDetail}`,
    };
  }

  const restoreEpoch = opts.attemptedEpoch + 1;
  setPanelRole(opts.db, {
    role: "primary",
    epoch: restoreEpoch,
    standbySourceUrl: opts.captured.standbySourceUrl,
    lastFencedReason: null,
    standbyTargetProfileId: opts.captured.standbyTargetProfileId,
  });
  recordTransferStep(
    opts.steps,
    opts.stepName,
    "ok",
    `restored source primary epoch=${restoreEpoch} after cutover failure`,
    t0,
    opts.onStepRecorded,
  );
  return { restoredSource: true, detail: "source restored" };
}

export function renderReadTargetControlPlaneScript(): string {
  return `set -e
DB=/var/lib/vpn-manager/vpn-manager.sqlite
if [ ! -f "$DB" ]; then echo ROW=; exit 0; fi
sqlite3 "$DB" "SELECT role||'|'||epoch||'|'||instance_id FROM panel_control_plane WHERE id=1"
`;
}

export function parseTargetControlPlaneRow(stdout: string): {
  role: string;
  epoch: number;
  instanceId: string;
} | null {
  const line = stdout
    .trim()
    .split("\n")
    .find((l) => l.includes("|"));
  if (!line) return null;
  const [role, epochStr, instanceId] = line.split("|");
  if (!role || !instanceId) return null;
  return { role, epoch: Number(epochStr) || 0, instanceId };
}