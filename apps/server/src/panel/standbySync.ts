import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getAppSettings, resolveEffectiveSubscriptionBaseUrl } from "../db/appSettings";
import { normalizeWebBasePathSlug, webBasePathPrefix } from "../security/webBasePath";
import {
  clearStandbyMirrorConfig,
  getPanelControlPlane,
  isPrimaryPanel,
  recordStandbySyncResult,
  setPanelRole,
  setStandbyMirrorConfig,
} from "./controlPlaneDb";
import {
  captureSourcePanelState,
  parseTargetControlPlaneRow,
  renderReadTargetControlPlaneScript,
  rollbackCutoverPreferSinglePrimary,
} from "./panelCutoverRollback";
import { buildLocalPrimaryPanelUrl, requirePublicPrimaryPanelUrl } from "./panelPublicUrl";
import { repointMgmtTunnels } from "./repointMgmtTunnels";
import { stampOwnerOnReachableProfiles } from "./ownerFence";
import {
  pushDbSnapshotToTarget,
  recordTransferStep,
  runPanelTransferPreflight,
  syncEnvAndServiceToTarget,
  type PanelTransferDeps,
  type TransferStepLog,
  vacuumIntoSnapshot,
  verifyPanelHealthOnTarget,
  configurePanelNginxOnTarget,
} from "./panelTransfer";
import { renderBootstrapDepsScript, renderStageCodeScript } from "./panelTransferScripts";
import { resolveProfileSshConnection } from "./profileSshConn";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { panelTransferJobBusy } from "./panelTransferJobs";

const DEFAULT_APP_PORT = 3000;

async function remoteExec(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  remoteScript: string,
  timeoutMs = 120_000,
) {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, { remoteScript, timeoutMs });
  const exitCode = res.code ?? (res as { exitCode?: number }).exitCode ?? 0;
  return { exitCode, stdout: res.stdout, stderr: res.stderr };
}

export type StandbySyncDeps = PanelTransferDeps;

export type ConfigureStandbyMirrorResult =
  | {
      ok: true;
      steps: TransferStepLog[];
      standbyPanelUrl: string;
      warnings: string[];
      dnsReminders: string[];
    }
  | {
      ok: false;
      code: "EXISTING_PANEL_DETECTED" | "PREFLIGHT_FAILED" | "STEP_FAILED" | "NOT_PRIMARY";
      steps: TransferStepLog[];
      detail?: string;
    };

export async function configureStandbyMirror(
  db: Database,
  deps: StandbySyncDeps,
  opts: {
    targetProfileId: number;
    targetPanelHost?: string;
    targetPanelPort?: number;
    conflictStrategy?: "abort" | "backup_and_replace";
    bootstrapMissingDeps?: boolean;
    primaryPanelUrl?: string;
    syncIntervalMin?: number;
  },
): Promise<ConfigureStandbyMirrorResult> {
  const steps: TransferStepLog[] = [];
  if (!isPrimaryPanel(db)) {
    return { ok: false, code: "NOT_PRIMARY", steps, detail: "Standby mirror can only be configured on primary" };
  }

  const preflight = await runPanelTransferPreflight(db, deps, opts);
  const bootstrapMissingDeps = opts.bootstrapMissingDeps !== false;

  if (preflight.existingPanel.detected && opts.conflictStrategy !== "backup_and_replace") {
    return {
      ok: false,
      code: "EXISTING_PANEL_DETECTED",
      steps,
      detail: "Target already has a panel install; choose backup_and_replace or abort",
    };
  }
  if (preflight.missingTools.length > 0 && !bootstrapMissingDeps) {
    return {
      ok: false,
      code: "PREFLIGHT_FAILED",
      steps,
      detail: `Missing tools: ${preflight.missingTools.join(", ")}`,
    };
  }
  if (!preflight.ok || preflight.checks.some((c) => c.status === "fail" && c.id !== "existing_panel")) {
    return { ok: false, code: "PREFLIGHT_FAILED", steps };
  }

  const ssh = await resolveProfileSshConnection(db, deps.masterKey, opts.targetProfileId);
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;
  let primaryUrl = opts.primaryPanelUrl?.trim() ?? "";
  if (!primaryUrl) {
    try {
      primaryUrl = requirePublicPrimaryPanelUrl(db, { localAppPort: appPort });
    } catch (e) {
      return {
        ok: false,
        code: "PREFLIGHT_FAILED",
        steps,
        detail: e instanceof Error ? e.message : String(e),
      };
    }
  } else if (primaryUrl.includes("127.0.0.1") || primaryUrl.includes("localhost")) {
    return {
      ok: false,
      code: "PREFLIGHT_FAILED",
      steps,
      detail: "primaryPanelUrl must be a public HTTPS URL, not loopback",
    };
  }
  const warnings = [...preflight.warnings];
  const dnsReminders = [...preflight.dnsReminders];

  let t = Date.now();
  if (preflight.existingPanel.detected && opts.conflictStrategy === "backup_and_replace") {
    const ts = Date.now();
    const script = `set -e
systemctl stop vpn-manager.service 2>/dev/null || true
if [ -f /var/lib/vpn-manager/vpn-manager.sqlite ]; then
  mv /var/lib/vpn-manager/vpn-manager.sqlite /var/lib/vpn-manager/vpn-manager.sqlite.pre-standby-${ts}.bak
  for ext in -wal -shm -journal; do
    if [ -f /var/lib/vpn-manager/vpn-manager.sqlite"\$ext" ]; then
      mv -f /var/lib/vpn-manager/vpn-manager.sqlite"\$ext" /var/lib/vpn-manager/vpn-manager.sqlite.pre-standby-${ts}.bak"\$ext"
    fi
  done
fi
echo BACKUP_OK`;
    const res = await remoteExec(deps, ssh, script, 120_000);
    recordTransferStep(steps, "backup_existing_target", res.exitCode === 0 ? "ok" : "fail", res.stdout.trim(), t);
    if (res.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, detail: "backup_existing_target failed" };
    }
  } else {
    recordTransferStep(steps, "backup_existing_target", "skipped", "n/a", t);
  }

  t = Date.now();
  if (preflight.missingTools.length > 0 && bootstrapMissingDeps) {
    const bootstrapRes = await remoteExec(deps, ssh, renderBootstrapDepsScript(preflight.missingTools), 600_000);
    recordTransferStep(
      steps,
      "bootstrap_deps",
      bootstrapRes.exitCode === 0 ? "ok" : "fail",
      bootstrapRes.stdout.trim(),
      t,
    );
    if (bootstrapRes.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, detail: "bootstrap_deps failed" };
    }
  } else {
    recordTransferStep(steps, "bootstrap_deps", "skipped", "skipped", t);
  }

  t = Date.now();
  const repoRoot = deps.repoRoot ?? process.cwd();
  const bundleLocal = `/tmp/vpn-manager-standby-${Date.now()}.bundle`;
  const bundleRes = await deps.localExec({
    cmd: ["git", "bundle", "create", bundleLocal, "HEAD"],
    cwd: repoRoot,
    timeoutMs: 180_000,
  });
  if (bundleRes.exitCode !== 0) {
    recordTransferStep(steps, "stage_code", "fail", bundleRes.stderr, t);
    return { ok: false, code: "STEP_FAILED", steps, detail: "git bundle failed" };
  }
  const remoteBundle = "/tmp/vpn-manager-standby.bundle";
  await deps.copyFileToRemote({ ssh, localPath: bundleLocal, remotePath: remoteBundle, mode: 0o600 });
  const stageRes = await remoteExec(deps, ssh, renderStageCodeScript(remoteBundle), 600_000);
  recordTransferStep(steps, "stage_code", stageRes.exitCode === 0 ? "ok" : "fail", stageRes.stdout.trim(), t);
  if (stageRes.exitCode !== 0) {
    return { ok: false, code: "STEP_FAILED", steps, detail: "stage_code failed" };
  }

  t = Date.now();
  const sync = await syncEnvAndServiceToTarget(deps, ssh);
  recordTransferStep(steps, "sync_env_and_service", sync.ok ? "ok" : "fail", sync.detail, t);
  if (!sync.ok) {
    return { ok: false, code: "STEP_FAILED", steps, detail: "sync_env_and_service failed" };
  }

  t = Date.now();
  const nginx = await configurePanelNginxOnTarget(deps, ssh, {
    db,
    panelHost: preflight.targetHost,
    panelPort: preflight.targetPanelPort,
    appPort,
    webBasePathSlug: slug,
    subscriptionBaseUrl: resolveEffectiveSubscriptionBaseUrl(db).effectiveSubscriptionBaseUrl,
  });
  if (!nginx.ok) {
    recordTransferStep(steps, "configure_nginx", "fail", nginx.detail, t);
    return { ok: false, code: "STEP_FAILED", steps, detail: nginx.detail };
  }
  warnings.push(...nginx.warnings);
  dnsReminders.push(...nginx.dnsReminders);
  recordTransferStep(steps, "configure_nginx", "ok", "nginx reloaded", t);

  t = Date.now();
  const escapedUrl = primaryUrl.replace(/'/g, "''");
  const standbySnap = `/tmp/vpn-manager-standby-init-${Date.now()}.sqlite`;
  await vacuumIntoSnapshot(
    db,
    deps.databasePath,
    standbySnap,
    `UPDATE panel_control_plane SET role = 'standby', standby_source_url = '${escapedUrl}', standby_target_profile_id = NULL, updated_at = datetime('now') WHERE id = 1;`,
  );
  try {
    await pushDbSnapshotToTarget(deps, ssh, standbySnap, { appPort, webBasePathSlug: slug });
  } catch (e) {
    recordTransferStep(steps, "stage_db_and_verify", "fail", e instanceof Error ? e.message : String(e), t);
    return { ok: false, code: "STEP_FAILED", steps, detail: "health check failed" };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", standbySnap], timeoutMs: 10_000 }).catch(() => {});
  }
  recordTransferStep(steps, "stage_db_and_verify", "ok", "health ok", t);

  setStandbyMirrorConfig(db, {
    targetProfileId: opts.targetProfileId,
    panelUrl: preflight.recommendedPanelUrl,
    panelHost: preflight.targetHost,
    panelPort: preflight.targetPanelPort,
    syncIntervalMin: opts.syncIntervalMin,
  });
  recordStandbySyncResult(db, { status: "ok" });

  return {
    ok: true,
    steps,
    standbyPanelUrl: preflight.recommendedPanelUrl,
    warnings,
    dnsReminders,
  };
}

export async function syncStandbySnapshotOnce(
  db: Database,
  deps: StandbySyncDeps,
): Promise<{ ok: boolean; error?: string }> {
  if (!isPrimaryPanel(db)) {
    return { ok: false, error: "not primary" };
  }
  const row = getPanelControlPlane(db);
  if (row.standby_target_profile_id == null || !row.standby_panel_url) {
    return { ok: false, error: "standby mirror not configured" };
  }

  const primaryUrl = requirePublicPrimaryPanelUrl(db, { localAppPort: deps.localAppPort });
  const escapedUrl = primaryUrl.replace(/'/g, "''");
  const standbySnap = `/tmp/vpn-manager-standby-sync-${Date.now()}.sqlite`;
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;

  try {
    const ssh = await resolveProfileSshConnection(db, deps.masterKey, row.standby_target_profile_id);
    const localMachine = await remoteExec(deps, ssh, `cat /etc/machine-id 2>/dev/null || echo`, 15_000);
    const localIdRes = await deps.localExec({ cmd: ["cat", "/etc/machine-id"], timeoutMs: 5_000 });
    if (
      localMachine.stdout.trim() &&
      localIdRes.stdout.trim() &&
      localMachine.stdout.trim() === localIdRes.stdout.trim()
    ) {
      throw new Error("refusing to sync standby onto local machine");
    }
    const remoteRow = await remoteExec(deps, ssh, renderReadTargetControlPlaneScript(), 60_000);
    const targetPlane = parseTargetControlPlaneRow(remoteRow.stdout);
    const localPlane = getPanelControlPlane(db);
    if (targetPlane?.role === "primary" && targetPlane.epoch > localPlane.epoch) {
      setPanelRole(db, {
        role: "standby",
        lastFencedReason: `Standby target has primary epoch ${targetPlane.epoch} > local ${localPlane.epoch}`,
      });
      throw new Error("local panel fenced: standby target has newer primary epoch");
    }
    await vacuumIntoSnapshot(
      db,
      deps.databasePath,
      standbySnap,
      `UPDATE panel_control_plane SET role = 'standby', standby_source_url = '${escapedUrl}', standby_target_profile_id = NULL, updated_at = datetime('now') WHERE id = 1;`,
    );
    await pushDbSnapshotToTarget(deps, ssh, standbySnap, { appPort, webBasePathSlug: slug });
    const healthOk = await verifyPanelHealthOnTarget(deps, ssh, appPort, settings.webBasePath);
    if (!healthOk) {
      throw new Error("standby health check failed after sync");
    }
    recordStandbySyncResult(db, { status: "ok" });
    return { ok: true };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    recordStandbySyncResult(db, { status: "error", error: message });
    return { ok: false, error: message };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", standbySnap], timeoutMs: 10_000 }).catch(() => {});
  }
}

async function findLocalPanelProfileId(
  db: Database,
  deps: StandbySyncDeps,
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
    .query<{ id: number; host: string; ip: string | null }, []>(
      `SELECT id, host, ip FROM vpn_profiles`,
    )
    .all();
  for (const p of profiles) {
    if (p.ip && localIps.has(p.ip)) return p.id;
    if (p.host && localIps.has(p.host)) return p.id;
  }
  if (localMachine) {
    for (const p of profiles) {
      try {
        const ssh = await resolveProfileSshConnection(db, deps.masterKey, p.id);
        const res = await remoteExec(deps, ssh, "cat /etc/machine-id 2>/dev/null || true", 15_000);
        if (res.stdout.trim() === localMachine) return p.id;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export type SwitchPrimaryResult =
  | {
      ok: true;
      newPanelUrl: string;
      epoch: number;
      steps: TransferStepLog[];
      dnsReminders: string[];
    }
  | { ok: false; code: string; detail?: string; steps: TransferStepLog[] };

export async function switchPrimaryToStandby(
  db: Database,
  deps: StandbySyncDeps,
): Promise<SwitchPrimaryResult> {
  const steps: TransferStepLog[] = [];
  if (!isPrimaryPanel(db)) {
    return { ok: false, code: "NOT_PRIMARY", steps, detail: "Only primary can switch to standby" };
  }
  const row = getPanelControlPlane(db);
  if (row.standby_target_profile_id == null || !row.standby_panel_url) {
    return { ok: false, code: "NO_STANDBY", steps, detail: "Standby mirror is not configured" };
  }

  const standbyUrl = row.standby_panel_url;
  const localPlane = getPanelControlPlane(db);
  const nextEpoch = localPlane.epoch + 1;
  const targetInstanceId = randomUUID();
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;
  const dnsReminders: string[] = [];

  const capturedSource = captureSourcePanelState(db);
  let t = Date.now();
  setPanelRole(db, {
    role: "standby",
    standbySourceUrl: standbyUrl,
    lastFencedReason: "switched primary to hot-standby",
  });
  recordTransferStep(steps, "freeze_primary", "ok", "local role=standby", t);

  t = Date.now();
  const cutoverSnap = `/tmp/vpn-manager-switch-primary-${Date.now()}.sqlite`;
  let sshTarget: ProfileSshTarget | null = null;
  const patch = `UPDATE panel_control_plane SET
    role = 'primary',
    epoch = ${nextEpoch},
    instance_id = '${targetInstanceId.replace(/'/g, "''")}',
    standby_source_url = NULL,
    standby_target_profile_id = NULL,
    standby_panel_url = NULL,
    standby_panel_host = NULL,
    standby_panel_port = NULL,
    updated_at = datetime('now')
  WHERE id = 1;`;
  try {
    await vacuumIntoSnapshot(db, deps.databasePath, cutoverSnap, patch);
    sshTarget = await resolveProfileSshConnection(db, deps.masterKey, row.standby_target_profile_id);
    await pushDbSnapshotToTarget(deps, sshTarget, cutoverSnap, {
      appPort,
      webBasePathSlug: slug,
    });
    const healthOk = await verifyPanelHealthOnTarget(deps, sshTarget, appPort, settings.webBasePath);
    if (!healthOk) {
      throw new Error("new primary health check failed");
    }
    recordTransferStep(steps, "promote_standby", "ok", `epoch=${nextEpoch}`, t);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    recordTransferStep(steps, "promote_standby", "fail", detail, t);
    if (sshTarget) {
      await rollbackCutoverPreferSinglePrimary({
        db,
        deps,
        ssh: sshTarget,
        steps,
        captured: capturedSource,
        attemptedEpoch: nextEpoch,
        appPort,
        slugPrefix: webBasePathPrefix(slug),
        stepName: "rollback_primary",
        neutralizeTarget: true,
      });
    } else {
      setPanelRole(db, { role: "primary", standbySourceUrl: null, lastFencedReason: null });
      recordTransferStep(steps, "rollback_primary", "ok", "restored local primary (no ssh)", Date.now());
    }
    return { ok: false, code: "STEP_FAILED", steps, detail };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", cutoverSnap], timeoutMs: 10_000 }).catch(() => {});
  }

  const oldPrimaryProfileId = await findLocalPanelProfileId(db, deps);
  clearStandbyMirrorConfig(db);
  if (oldPrimaryProfileId != null) {
    setStandbyMirrorConfig(db, {
      targetProfileId: oldPrimaryProfileId,
      panelUrl: standbyUrl,
      panelHost: row.standby_panel_host ?? new URL(standbyUrl).hostname,
      panelPort: row.standby_panel_port ?? 2053,
      syncIntervalMin: row.standby_sync_interval_min ?? 60,
    });
    dnsReminders.push(`Relinked standby mirror to former primary profile #${oldPrimaryProfileId}.`);
  } else {
    dnsReminders.push(
      "Could not find former primary VPN profile for standby relink; configure standby manually.",
    );
  }

  t = Date.now();
  const repoint = await repointMgmtTunnels({
    db,
    deps,
    masterKey: deps.masterKey,
    newPanelHost: row.standby_panel_host ?? new URL(standbyUrl).hostname,
    primarySsh: sshTarget!,
    primaryProfileId: row.standby_target_profile_id ?? undefined,
    steps,
  });
  if (!repoint.ok) {
    recordTransferStep(steps, "repoint_mgmt_tunnels", "fail", repoint.detail, t);
    return { ok: false, code: "STEP_FAILED", steps, detail: repoint.detail };
  }
  recordTransferStep(steps, "repoint_mgmt_tunnels", "ok", repoint.detail, t);

  t = Date.now();
  const stampResults = await stampOwnerOnReachableProfiles({
    db,
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    instanceId: targetInstanceId,
    epoch: nextEpoch,
  });
  recordTransferStep(
    steps,
    "stamp_managed_nodes",
    "ok",
    `${stampResults.filter((r) => r.ok).length}/${stampResults.length} stamped`,
    t,
  );

  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  if (effectiveSubscriptionBaseUrl.trim()) {
    dnsReminders.push(
      `Point subscription and panel DNS to the new primary host (${row.standby_panel_host ?? "standby target"}).`,
    );
  }

  return {
    ok: true,
    newPanelUrl: standbyUrl,
    epoch: nextEpoch,
    steps,
    dnsReminders,
  };
}

export function unlinkStandbyMirror(db: Database): void {
  if (!isPrimaryPanel(db)) {
    throw new Error("Only primary panel can unlink standby mirror");
  }
  clearStandbyMirrorConfig(db);
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let schedulerRunning = false;

export function startStandbySyncScheduler(db: Database, deps: StandbySyncDeps): void {
  stopStandbySyncScheduler();
  const tick = async () => {
    if (schedulerRunning) return;
    if (panelTransferJobBusy()) return;
    if (!isPrimaryPanel(db)) return;
    const row = getPanelControlPlane(db);
    if (row.standby_target_profile_id == null) return;
    const intervalMin = row.standby_sync_interval_min ?? 15;
    if (row.last_standby_sync_at) {
      const last = Date.parse(row.last_standby_sync_at.endsWith("Z") ? row.last_standby_sync_at : `${row.last_standby_sync_at}Z`);
      if (Number.isFinite(last) && Date.now() - last < intervalMin * 60_000) {
        return;
      }
    }
    schedulerRunning = true;
    try {
      await syncStandbySnapshotOnce(db, deps);
    } catch (e) {
      console.error("standby sync scheduler tick failed", e);
    } finally {
      schedulerRunning = false;
    }
  };
  void tick();
  schedulerTimer = setInterval(() => {
    void tick();
  }, 60_000);
}

export function stopStandbySyncScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}