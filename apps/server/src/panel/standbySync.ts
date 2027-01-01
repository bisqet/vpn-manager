import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getAppSettings, resolveEffectiveSubscriptionBaseUrl } from "../db/appSettings";
import { normalizeWebBasePathSlug } from "../security/webBasePath";
import {
  clearAllStandbyMirrors,
  clearStandbyMirrorConfig,
  getPanelControlPlane,
  getStandbyMirror,
  isPrimaryPanel,
  listStandbyMirrors,
  recordStandbyMirrorSyncResult,
  recordStandbySyncResult,
  removeStandbyMirror,
  setPanelRole,
  setStandbySourceProfileId,
  sqlClearLastPromoteField,
  sqlSyncLegacyStandbyMirrorColumns,
  upsertStandbyMirror,
  type StandbyMirrorDto,
} from "./controlPlaneDb";
import {
  captureSourcePanelState,
  parseTargetControlPlaneRow,
  renderReadTargetControlPlaneScript,
  rollbackCutoverPreferSinglePrimary,
} from "./panelCutoverRollback";
import { panelHostPortFromUrl } from "./panelLocalProfile";
import { panelPublicHealthCheckPath } from "./panelNginx";
import {
  panelIdentityPathFromDeps,
  tryResolveLocalPanelIdentity,
  writePanelIdentityFile,
  writePanelIdentityOnRemote,
} from "./panelIdentity";
import { getPersistedPrimaryPublicPanelUrl } from "./panelPublicUrl";
import { requirePublicPrimaryPanelUrl } from "./panelPublicUrl";
import { repointFullySucceeded, repointMgmtTunnels } from "./repointMgmtTunnels";
import { MGMT_PORTAL_SERVICE_NAME } from "../vpn/mgmtTunnelConfig";
import { stampOwnerOnReachableProfiles } from "./ownerFence";
import {
  buildMgmtTunnelPanelHostPatchSql,
  configurePanelNginxOnTarget,
  createStagedCommitArchive,
  ensureRemotePanelCodeMatchesLocal,
  pushDbSnapshotToTarget,
  resolveLocalCommitSha,
  recordTransferStep,
  runPanelTransferPreflight,
  syncEnvAndServiceToTarget,
  type PanelTransferDeps,
  type TransferStepLog,
  vacuumIntoSnapshot,
  verifyPanelHealthOnTarget,
} from "./panelTransfer";
import { renderBootstrapDepsScript, renderStageCodeFromArchiveScript } from "./panelTransferScripts";
import { resolveProfileSshConnection } from "./profileSshConn";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { formatSshErrorMessage, isTransientSshTransportError } from "../vpn/sshTransportErrors";
import { panelTransferJobBusy } from "./panelTransferJobs";
import { getHostSni443Front } from "../relay/sni443/hostSni443Db";
import { reconcileEntryHostSni443Front } from "../relay/sni443/sni443Reconcile";

const DEFAULT_APP_PORT = 3000;

export function buildStandbyTargetSnapshotSql(
  primaryUrl: string,
  sourceProfileId: number | null,
): string {
  const escapedUrl = primaryUrl.replace(/'/g, "''");
  const sourceProfSql = sourceProfileId != null ? String(sourceProfileId) : "NULL";
  return `UPDATE panel_control_plane SET role = 'standby', standby_source_url = '${escapedUrl}', standby_source_profile_id = ${sourceProfSql}, standby_target_profile_id = NULL, standby_panel_url = NULL, standby_panel_host = NULL, standby_panel_port = NULL, ${sqlClearLastPromoteField()} updated_at = datetime('now') WHERE id = 1;`;
}

async function remoteExec(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
  remoteScript: string,
  timeoutMs = 120_000,
) {
  const res = await execSshWithMgmtTunnelFallback(deps.sshExec, ssh, { remoteScript, timeoutMs });
  return { exitCode: res.code, stdout: res.stdout, stderr: res.stderr };
}

const STANDBY_SYNC_MACHINE_ID_TIMEOUT_MS = 15_000;
const STANDBY_SYNC_MACHINE_ID_ATTEMPTS = 3;
const STANDBY_SYNC_MACHINE_ID_BACKOFF_MS = 400;

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}

async function remoteExecMachineIdWithRetry(
  deps: PanelTransferDeps,
  ssh: ProfileSshTarget,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const remoteScript = `cat /etc/machine-id 2>/dev/null || echo`;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= STANDBY_SYNC_MACHINE_ID_ATTEMPTS; attempt++) {
    try {
      return await remoteExec(deps, ssh, remoteScript, STANDBY_SYNC_MACHINE_ID_TIMEOUT_MS);
    } catch (err) {
      lastErr = err;
      const msg = formatSshErrorMessage(err);
      const retry = attempt < STANDBY_SYNC_MACHINE_ID_ATTEMPTS && isTransientSshTransportError(msg);
      if (!retry) throw err;
      await sleepMs(STANDBY_SYNC_MACHINE_ID_BACKOFF_MS * attempt);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(formatSshErrorMessage(lastErr));
}

/** Milliseconds to wait after the last sync attempt before running another scheduled sync. */
export function standbySyncCooldownMs(row: ReturnType<typeof getPanelControlPlane>): number {
  const intervalMin = row.standby_sync_interval_min ?? 15;
  if (row.last_standby_sync_status === "error") {
    return Math.min(5, intervalMin) * 60_000;
  }
  return intervalMin * 60_000;
}

export function standbyMirrorCooldownMs(mirror: StandbyMirrorDto): number {
  const intervalMin = mirror.syncIntervalMin ?? 15;
  if (mirror.lastSyncStatus === "error") {
    return Math.min(5, intervalMin) * 60_000;
  }
  return intervalMin * 60_000;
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

function recordStep(
  deps: StandbySyncDeps,
  steps: TransferStepLog[],
  step: string,
  status: TransferStepLog["status"],
  detail: string,
  started: number,
) {
  recordTransferStep(steps, step, status, detail, started, deps.onStepRecorded);
}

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
    autoProvisioned?: boolean;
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
    const failedChecks = preflight.checks.filter(
      (c) => c.status === "fail" && c.id !== "existing_panel",
    );
    const detail =
      failedChecks.length > 0
        ? failedChecks.map((c) => `${c.id}: ${c.detail}`).join("; ")
        : "Preflight checks failed";
    return { ok: false, code: "PREFLIGHT_FAILED", steps, detail };
  }

  const ssh = await resolveProfileSshConnection(db, deps.masterKey, opts.targetProfileId);
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;
  const identityPath = panelIdentityPathFromDeps(deps);
  let primaryUrl = opts.primaryPanelUrl?.trim() ?? "";
  if (!primaryUrl) {
    try {
      primaryUrl = await requirePublicPrimaryPanelUrl(db, {
        localAppPort: appPort,
        panelIdentityPath: identityPath,
        sourceConfigDir: deps.sourceConfigDir,
      });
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
    recordStep(deps, steps, "backup_existing_target", res.exitCode === 0 ? "ok" : "fail", res.stdout.trim(), t);
    if (res.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, detail: "backup_existing_target failed" };
    }
  } else {
    recordStep(deps, steps, "backup_existing_target", "skipped", "n/a", t);
  }

  t = Date.now();
  if (preflight.missingTools.length > 0 && bootstrapMissingDeps) {
    const bootstrapRes = await remoteExec(deps, ssh, renderBootstrapDepsScript(preflight.missingTools), 600_000);
    recordStep(
      deps,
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
    recordStep(deps, steps, "bootstrap_deps", "skipped", "skipped", t);
  }

  t = Date.now();
  const repoRoot = deps.repoRoot ?? process.cwd();
  let archiveLocal = "";
  let remoteArchive = "";
  try {
    const staged = await createStagedCommitArchive(deps, repoRoot);
    archiveLocal = staged.localPath;
    remoteArchive = `/tmp/vpn-manager-standby-code-${Date.now()}.tar.gz`;
    await deps.copyFileToRemote({
      ssh,
      localPath: archiveLocal,
      remotePath: remoteArchive,
      mode: 0o600,
    });
    const stageRes = await remoteExec(
      deps,
      ssh,
      renderStageCodeFromArchiveScript(remoteArchive, staged.commitSha),
      600_000,
    );
    recordStep(deps, steps, "stage_code", stageRes.exitCode === 0 ? "ok" : "fail", stageRes.stdout.trim(), t);
    if (stageRes.exitCode !== 0) {
      return { ok: false, code: "STEP_FAILED", steps, detail: "stage_code failed" };
    }
  } catch (e) {
    recordStep(deps, steps, "stage_code", "fail", e instanceof Error ? e.message : String(e), t);
    return { ok: false, code: "STEP_FAILED", steps, detail: "stage_code failed" };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", archiveLocal], timeoutMs: 10_000 }).catch(() => {});
    if (remoteArchive) {
      await remoteExec(
        deps,
        ssh,
        `rm -f '${remoteArchive.replace(/'/g, "'\\''")}' 2>/dev/null || true`,
        30_000,
      ).catch(() => {});
    }
  }

  t = Date.now();
  const sync = await syncEnvAndServiceToTarget(deps, ssh);
  recordStep(deps, steps, "sync_env_and_service", sync.ok ? "ok" : "fail", sync.detail, t);
  if (!sync.ok) {
    return { ok: false, code: "STEP_FAILED", steps, detail: "sync_env_and_service failed" };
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
    recordStep(deps, steps, "configure_nginx", "fail", nginx.detail, t);
    return { ok: false, code: "STEP_FAILED", steps, detail: nginx.detail };
  }
  warnings.push(...nginx.warnings);
  dnsReminders.push(...nginx.dnsReminders);
  recordStep(deps, steps, "configure_nginx", "ok", "nginx reloaded", t);

  t = Date.now();
  if (getHostSni443Front(db, opts.targetProfileId)?.enabled) {
    const sniFront = await reconcileEntryHostSni443Front({
      db,
      masterKey: deps.masterKey,
      entryProfileId: opts.targetProfileId,
      sshExec: deps.sshExec,
      stamp: `standby-init-${opts.targetProfileId}-${Date.now()}`,
    });
    if (!sniFront.ok) {
      recordStep(deps, steps, "sni443_front", "fail", sniFront.error, t);
      return { ok: false, code: "STEP_FAILED", steps, detail: sniFront.error };
    }
    recordStep(deps, steps, "sni443_front", "ok", "stream front reconciled", t);
  } else {
    recordStep(deps, steps, "sni443_front", "skipped", "host sni443 front disabled", t);
  }

  t = Date.now();
  try {
    await writePanelIdentityOnRemote(deps, ssh, {
      panelUrl: preflight.recommendedPanelUrl,
      profileId: opts.targetProfileId,
    });
    recordStep(deps, steps, "write_panel_identity", "ok", "target panel-identity.json", t);
  } catch (e) {
    recordStep(
      deps,
      steps,
      "write_panel_identity",
      "fail",
      e instanceof Error ? e.message : String(e),
      t,
    );
    return { ok: false, code: "STEP_FAILED", steps, detail: "write_panel_identity failed" };
  }

  t = Date.now();
  const standbySnap = `/tmp/vpn-manager-standby-init-${Date.now()}.sqlite`;
  await vacuumIntoSnapshot(
    db,
    deps.databasePath,
    standbySnap,
    buildStandbyTargetSnapshotSql(primaryUrl, sourceProfileId),
  );
  try {
    await pushDbSnapshotToTarget(deps, ssh, standbySnap, { appPort, webBasePathSlug: slug });
  } catch (e) {
    recordStep(deps, steps, "stage_db_and_verify", "fail", e instanceof Error ? e.message : String(e), t);
    return { ok: false, code: "STEP_FAILED", steps, detail: "health check failed" };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", standbySnap], timeoutMs: 10_000 }).catch(() => {});
  }
  recordStep(deps, steps, "stage_db_and_verify", "ok", "health ok", t);

  upsertStandbyMirror(db, {
    targetProfileId: opts.targetProfileId,
    panelUrl: preflight.recommendedPanelUrl,
    panelHost: preflight.targetHost,
    panelPort: preflight.targetPanelPort,
    syncIntervalMin: opts.syncIntervalMin,
    autoProvisioned: opts.autoProvisioned,
    resetSyncState: true,
  });
  recordStandbyMirrorSyncResult(db, opts.targetProfileId, { status: "ok" });

  return {
    ok: true,
    steps,
    standbyPanelUrl: preflight.recommendedPanelUrl,
    warnings,
    dnsReminders,
  };
}

async function syncStandbyMirrorToTarget(
  db: Database,
  deps: StandbySyncDeps,
  mirror: StandbyMirrorDto,
  standbySnap: string,
  slug: string,
  appPort: number,
  webBasePath: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const ssh = await resolveProfileSshConnection(db, deps.masterKey, mirror.targetProfileId);
    const localMachine = await remoteExecMachineIdWithRetry(deps, ssh);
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
    const repoRoot = deps.repoRoot ?? process.cwd();
    try {
      await resolveLocalCommitSha(deps, repoRoot);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new Error(`standby code sync blocked: ${detail}`);
    }
    await ensureRemotePanelCodeMatchesLocal(deps, ssh, repoRoot, {
      remoteArchiveBasename: "vpn-manager-standby-sync-code",
    });
    await pushDbSnapshotToTarget(deps, ssh, standbySnap, { appPort, webBasePathSlug: slug });
    const healthOk = await verifyPanelHealthOnTarget(deps, ssh, appPort, webBasePath);
    if (!healthOk) {
      throw new Error("standby health check failed after sync");
    }
    if (getHostSni443Front(db, mirror.targetProfileId)?.enabled) {
      const sniFront = await reconcileEntryHostSni443Front({
        db,
        masterKey: deps.masterKey,
        entryProfileId: mirror.targetProfileId,
        sshExec: deps.sshExec,
        stamp: `standby-mirror-${mirror.targetProfileId}-${Date.now()}`,
      });
      if (!sniFront.ok) {
        throw new Error(sniFront.error);
      }
    }
    recordStandbyMirrorSyncResult(db, mirror.targetProfileId, { status: "ok" });
    return { ok: true };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    recordStandbyMirrorSyncResult(db, mirror.targetProfileId, { status: "error", error: message });
    return { ok: false, error: message };
  }
}

export async function syncStandbySnapshotOnce(
  db: Database,
  deps: StandbySyncDeps,
  opts?: { targetProfileId?: number },
): Promise<{
  ok: boolean;
  results: Array<{ targetProfileId: number; ok: boolean; error?: string }>;
  error?: string;
}> {
  if (!isPrimaryPanel(db)) {
    return { ok: false, results: [], error: "not primary" };
  }
  let mirrors = listStandbyMirrors(db);
  if (opts?.targetProfileId != null) {
    const m = getStandbyMirror(db, opts.targetProfileId);
    if (!m) {
      return {
        ok: false,
        results: [],
        error: `standby mirror not found for profile ${opts.targetProfileId}`,
      };
    }
    mirrors = [m];
  }
  if (mirrors.length === 0) {
    return { ok: false, results: [], error: "standby mirror not configured" };
  }

  const primaryUrl = await requirePublicPrimaryPanelUrl(db, {
    localAppPort: deps.localAppPort,
    panelIdentityPath: deps.panelIdentityPath,
    sourceConfigDir: deps.sourceConfigDir,
  });
  const identityPath = panelIdentityPathFromDeps(deps);
  const lookupDeps = {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec: (args: { cmd: string[]; timeoutMs?: number }) =>
      deps.localExec({ ...args, cmd: args.cmd }),
    panelIdentityPath: identityPath,
    sourceConfigDir: deps.sourceConfigDir,
  };
  const localIdentity = await tryResolveLocalPanelIdentity(db, lookupDeps);
  const sourceProfileId = localIdentity?.profileId ?? null;
  const standbySnap = `/tmp/vpn-manager-standby-sync-${Date.now()}.sqlite`;
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const appPort = deps.localAppPort ?? DEFAULT_APP_PORT;

  const results: Array<{ targetProfileId: number; ok: boolean; error?: string }> = [];
  try {
    await vacuumIntoSnapshot(
      db,
      deps.databasePath,
      standbySnap,
      buildStandbyTargetSnapshotSql(primaryUrl, sourceProfileId),
    );
    for (const mirror of mirrors) {
      const one = await syncStandbyMirrorToTarget(
        db,
        deps,
        mirror,
        standbySnap,
        slug,
        appPort,
        settings.webBasePath,
      );
      results.push({
        targetProfileId: mirror.targetProfileId,
        ok: one.ok,
        error: one.error,
      });
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    recordStandbySyncResult(db, { status: "error", error: message });
    return { ok: false, results, error: message };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", standbySnap], timeoutMs: 10_000 }).catch(() => {});
  }
  const ok = results.length > 0 && results.every((r) => r.ok);
  const firstFail = results.find((r) => !r.ok);
  if (!ok && firstFail) {
    recordStandbySyncResult(db, {
      status: "error",
      error: firstFail.error ?? "one or more standby syncs failed",
    });
  } else if (ok) {
    recordStandbySyncResult(db, { status: "ok" });
  }
  return { ok, results, error: firstFail?.error };
}

export type SwitchPrimaryResult =
  | {
      ok: true;
      newPanelUrl: string;
      epoch: number;
      steps: TransferStepLog[];
      dnsReminders: string[];
      cutoverSucceeded: true;
      postCutoverWarnings?: string[];
    }
  | { ok: false; code: string; detail?: string; steps: TransferStepLog[]; cutoverSucceeded?: boolean };

function buildSwitchPrimaryCutoverPatchSql(opts: {
  nextEpoch: number;
  targetInstanceId: string;
  standbyUrl: string;
  newPrimaryHost: string;
  promotedTargetProfileId: number;
  formerPrimaryProfileId: number | null;
  formerPrimaryUrl: string;
  formerPrimaryHost: string;
  formerPrimaryPort: number;
  syncIntervalMin: number;
}): string {
  const escUrl = opts.standbyUrl.replace(/'/g, "''");
  const escInst = opts.targetInstanceId.replace(/'/g, "''");
  const escFormerUrl = opts.formerPrimaryUrl.replace(/'/g, "''");
  const escFormerHost = opts.formerPrimaryHost.replace(/'/g, "''");
  const formerInsert =
    opts.formerPrimaryProfileId != null && opts.formerPrimaryUrl.trim() !== ""
      ? `INSERT OR REPLACE INTO panel_standby_mirrors (
          target_profile_id, panel_url, panel_host, panel_port, sync_interval_min,
          last_sync_at, last_sync_status, last_sync_error, auto_provisioned, updated_at
        ) VALUES (
          ${opts.formerPrimaryProfileId}, '${escFormerUrl}', '${escFormerHost}', ${opts.formerPrimaryPort},
          ${opts.syncIntervalMin}, NULL, NULL, NULL, 0, datetime('now')
        );`
      : "";
  return `DELETE FROM panel_standby_mirrors WHERE target_profile_id = ${opts.promotedTargetProfileId};
${formerInsert}
UPDATE panel_control_plane SET
  role = 'primary',
  epoch = ${opts.nextEpoch},
  instance_id = '${escInst}',
  primary_public_panel_url = '${escUrl}',
  standby_source_url = NULL,
  standby_source_profile_id = NULL,
  ${sqlClearLastPromoteField().replace(/,$/, "")},
  updated_at = datetime('now')
WHERE id = 1;
${buildMgmtTunnelPanelHostPatchSql(opts.newPrimaryHost)}
${sqlSyncLegacyStandbyMirrorColumns()}`;
}

export async function switchPrimaryToStandby(
  db: Database,
  deps: StandbySyncDeps,
  opts?: { targetProfileId?: number },
): Promise<SwitchPrimaryResult> {
  const steps: TransferStepLog[] = [];
  if (!isPrimaryPanel(db)) {
    return { ok: false, code: "NOT_PRIMARY", steps, detail: "Only primary can switch to standby" };
  }
  const mirrors = listStandbyMirrors(db);
  if (mirrors.length === 0) {
    return { ok: false, code: "NO_STANDBY", steps, detail: "Standby mirror is not configured" };
  }
  let targetMirror: StandbyMirrorDto | undefined;
  if (opts?.targetProfileId != null) {
    targetMirror = mirrors.find((m) => m.targetProfileId === opts.targetProfileId);
    if (!targetMirror) {
      return {
        ok: false,
        code: "NO_STANDBY",
        steps,
        detail: `No standby mirror for profile ${opts.targetProfileId}`,
      };
    }
  } else if (mirrors.length === 1) {
    targetMirror = mirrors[0]!;
  } else {
    return {
      ok: false,
      code: "TARGET_REQUIRED",
      detail: "Specify targetProfileId when multiple standby mirrors are configured",
      steps,
    };
  }

  const standbyUrl = targetMirror.panelUrl;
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
  recordStep(deps, steps, "freeze_primary", "ok", "local role=standby", t);

  t = Date.now();
  const cutoverSnap = `/tmp/vpn-manager-switch-primary-${Date.now()}.sqlite`;
  let sshTarget: ProfileSshTarget | null = null;
  const newPrimaryHost = targetMirror.panelHost || new URL(standbyUrl).hostname;
  const promotedTargetProfileId = targetMirror.targetProfileId;
  let formerPrimaryUrl = "";
  const identityPath = panelIdentityPathFromDeps(deps);
  const switchLookupDeps = {
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    localExec: (args: { cmd: string[]; timeoutMs?: number }) =>
      deps.localExec({ ...args, cmd: args.cmd }),
    panelIdentityPath: identityPath,
    sourceConfigDir: deps.sourceConfigDir,
  };
  const localBeforeSwitch = await tryResolveLocalPanelIdentity(db, switchLookupDeps);
  const oldPrimaryProfileId = localBeforeSwitch?.profileId ?? null;
  try {
    formerPrimaryUrl = await requirePublicPrimaryPanelUrl(db, {
      localAppPort: appPort,
      panelIdentityPath: identityPath,
      sourceConfigDir: deps.sourceConfigDir,
    });
  } catch {
    formerPrimaryUrl = "";
  }
  let formerPrimaryHost = "";
  let formerPrimaryPort = 2053;
  if (formerPrimaryUrl) {
    try {
      const parsed = panelHostPortFromUrl(formerPrimaryUrl);
      formerPrimaryHost = parsed.host;
      formerPrimaryPort = parsed.port;
    } catch {
      formerPrimaryUrl = "";
    }
  }
  const patch = buildSwitchPrimaryCutoverPatchSql({
    nextEpoch,
    targetInstanceId,
    standbyUrl,
    newPrimaryHost,
    promotedTargetProfileId,
    formerPrimaryProfileId: oldPrimaryProfileId,
    formerPrimaryUrl,
    formerPrimaryHost,
    formerPrimaryPort,
    syncIntervalMin: targetMirror.syncIntervalMin ?? 15,
  });
  try {
    await vacuumIntoSnapshot(db, deps.databasePath, cutoverSnap, patch);
    sshTarget = await resolveProfileSshConnection(db, deps.masterKey, promotedTargetProfileId);
    const repoRoot = deps.repoRoot ?? process.cwd();
    const alignT = Date.now();
    try {
      const aligned = await ensureRemotePanelCodeMatchesLocal(deps, sshTarget, repoRoot, {
        remoteArchiveBasename: "vpn-manager-switch-primary-code",
      });
      recordStep(
        deps,
        steps,
        "align_standby_code",
        "ok",
        aligned.restaged ? `restaged to ${aligned.localSha}` : `already at ${aligned.localSha}`,
        alignT,
      );
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      recordStep(deps, steps, "align_standby_code", "fail", detail, alignT);
      throw e;
    }
    await pushDbSnapshotToTarget(deps, sshTarget, cutoverSnap, {
      appPort,
      webBasePathSlug: slug,
    });
    const healthOk = await verifyPanelHealthOnTarget(deps, sshTarget, appPort, settings.webBasePath);
    if (!healthOk) {
      throw new Error("new primary health check failed");
    }
    const rowRes = await remoteExec(deps, sshTarget, renderReadTargetControlPlaneScript(), 60_000);
    const promotedRow = parseTargetControlPlaneRow(rowRes.stdout);
    if (
      !promotedRow ||
      promotedRow.role !== "primary" ||
      promotedRow.epoch !== nextEpoch ||
      promotedRow.instanceId !== targetInstanceId
    ) {
      throw new Error("new primary DB control plane row verification failed");
    }
    recordStep(deps, steps, "promote_standby", "ok", `epoch=${nextEpoch}`, t);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    recordStep(deps, steps, "promote_standby", "fail", detail, t);
    if (sshTarget) {
      await rollbackCutoverPreferSinglePrimary({
        db,
        deps,
        ssh: sshTarget,
        steps,
        captured: capturedSource,
        attemptedEpoch: nextEpoch,
        appPort,
        healthPath: panelPublicHealthCheckPath(slug),
        stepName: "rollback_primary",
        neutralizeTarget: true,
        onStepRecorded: deps.onStepRecorded,
      });
    } else {
      setPanelRole(db, {
        role: "primary",
        epoch: nextEpoch + 1,
        standbySourceUrl: capturedSource.standbySourceUrl,
        lastFencedReason: null,
        standbyTargetProfileId: capturedSource.standbyTargetProfileId,
      });
      recordStep(deps, steps, "rollback_primary", "ok", "restored local primary (no ssh)", Date.now());
    }
    return { ok: false, code: "STEP_FAILED", steps, detail };
  } finally {
    await deps.localExec({ cmd: ["rm", "-f", cutoverSnap], timeoutMs: 10_000 }).catch(() => {});
  }

  setPanelRole(db, {
    role: "standby",
    epoch: nextEpoch,
    standbySourceUrl: standbyUrl,
    lastFencedReason: "switched primary to hot-standby",
  });
  setStandbySourceProfileId(db, promotedTargetProfileId);

  const postCutoverWarnings: string[] = [];
  clearAllStandbyMirrors(db);

  if (oldPrimaryProfileId != null && formerPrimaryUrl) {
    dnsReminders.push(
      `New primary retains sibling standbys and mirrors to former primary profile #${oldPrimaryProfileId}.`,
    );
  } else {
    postCutoverWarnings.push(
      "Cutover succeeded; could not identify former primary profile — configure standby on the new primary manually.",
    );
  }

  t = Date.now();
  const stampResults = await stampOwnerOnReachableProfiles({
    db,
    masterKey: deps.masterKey,
    sshExec: deps.sshExec,
    instanceId: targetInstanceId,
    epoch: nextEpoch,
  });
  const stamped = stampResults.filter((r) => r.ok).length;
  if (stamped < stampResults.length) {
    postCutoverWarnings.push(`Owner stamp partial: ${stamped}/${stampResults.length} nodes updated`);
  }
  recordStep(
    deps,
    steps,
    "stamp_managed_nodes",
    stamped === stampResults.length ? "ok" : stamped > 0 ? "warning" : "fail",
    `${stamped}/${stampResults.length} stamped${stamped < stampResults.length ? " (partial)" : ""}`,
    t,
  );

  t = Date.now();
  const repoint = await repointMgmtTunnels({
    db,
    deps,
    masterKey: deps.masterKey,
    newPanelHost: newPrimaryHost,
    primarySsh: sshTarget!,
    primaryProfileId: promotedTargetProfileId,
    steps,
    onStepRecorded: deps.onStepRecorded,
    cutoverAlreadySucceeded: true,
  });
  if (!repoint.ok) {
    postCutoverWarnings.push(`Management tunnel portal apply failed: ${repoint.detail}`);
  } else {
    postCutoverWarnings.push(...repoint.warnings);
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
  }

  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  if (effectiveSubscriptionBaseUrl.trim()) {
    dnsReminders.push(
      `Point subscription and panel DNS to the new primary host (${targetMirror.panelHost || "standby target"}).`,
    );
  }

  return {
    ok: true,
    newPanelUrl: standbyUrl,
    epoch: nextEpoch,
    steps,
    dnsReminders,
    cutoverSucceeded: true,
    postCutoverWarnings: postCutoverWarnings.length ? postCutoverWarnings : undefined,
  };
}

export function unlinkStandbyMirror(db: Database, targetProfileId?: number): void {
  if (!isPrimaryPanel(db)) {
    throw new Error("Only primary panel can unlink standby mirror");
  }
  if (targetProfileId != null) {
    removeStandbyMirror(db, targetProfileId);
    return;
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
    const mirrors = listStandbyMirrors(db);
    if (mirrors.length === 0) return;
    const due = mirrors.filter((mirror) => {
      const cooldownMs = standbyMirrorCooldownMs(mirror);
      if (!mirror.lastSyncAt) return true;
      const last = Date.parse(
        mirror.lastSyncAt.endsWith("Z") ? mirror.lastSyncAt : `${mirror.lastSyncAt}Z`,
      );
      return !Number.isFinite(last) || Date.now() - last >= cooldownMs;
    });
    if (due.length === 0) return;
    schedulerRunning = true;
    try {
      for (const mirror of due) {
        await syncStandbySnapshotOnce(db, deps, { targetProfileId: mirror.targetProfileId });
      }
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