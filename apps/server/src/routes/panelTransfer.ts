import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import {
  dismissLastPromote,
  getPanelControlPlane,
  isPrimaryPanel,
  parseLastTransfer,
  recordLastPromote,
  resolveLastPromoteForStatus,
  listStandbyMirrors,
  standbyMirrorFromRow,
} from "../panel/controlPlaneDb";
import { getAutoStandbyQueueStatus } from "../panel/autoStandbyQueue";
import {
  configureStandbyMirror,
  syncStandbySnapshotOnce,
  switchPrimaryToStandby,
  unlinkStandbyMirror,
} from "../panel/standbySync";
import {
  defaultPanelTransferDeps,
  executePanelTransfer,
  promoteStandbyPanel,
  runPanelTransferPreflight,
} from "../panel/panelTransfer";
import { buildCopyFileToRemoteViaSsh } from "../panel/panelTransferCopy";
import {
  acknowledgePanelTransferJobRetire,
  beginPanelTransferJob,
  failPanelTransferJob,
  finishPanelTransferJob,
  getActivePanelTransferJob,
  getPanelTransferJob,
  panelTransferJobBusy,
  pushPanelTransferJobStep,
  setPanelTransferRetireSourceHandler,
} from "../panel/panelTransferJobs";
import { publicPanelUrlFromRequest, setPrimaryPublicPanelUrl } from "../panel/panelPublicUrl";
import { normalizeWebBasePathSlug } from "../security/webBasePath";
import { getAppSettings } from "../db/appSettings";
import type { SshExecFn } from "../vpn/sshExec";

export type PanelTransferRouteOptions = {
  masterKey: Uint8Array;
  databasePath: string;
  sshExec?: SshExecFn;
};

function profileLabel(db: Database, profileId: number): string | null {
  const row = db
    .query<{ label: string }, [number]>(`SELECT label FROM vpn_profiles WHERE id = ?`)
    .get(profileId);
  return row?.label ?? null;
}

function statusDto(db: Database) {
  const row = getPanelControlPlane(db);
  const mirrors = listStandbyMirrors(db);
  const settings = getAppSettings(db);
  return {
    instanceId: row.instance_id,
    role: row.role,
    epoch: row.epoch,
    standbySourceUrl: row.standby_source_url,
    lastFencedAt: row.last_fenced_at,
    lastFencedReason: row.last_fenced_reason,
    lastTransfer: parseLastTransfer(row.last_transfer_json),
    lastPromote: resolveLastPromoteForStatus(db),
    activeJob: getActivePanelTransferJob(),
    standbyMirror: standbyMirrorFromRow(row),
    standbyMirrors: mirrors.map((m) => ({
      ...m,
      targetLabel: profileLabel(db, m.targetProfileId),
    })),
    autoStandbyOnNewServer: settings.autoStandbyOnNewServer,
    autoStandby: getAutoStandbyQueueStatus(),
  };
}

export function panelTransferRoutes(db: Database, opts: PanelTransferRouteOptions): Hono {
  const app = new Hono();

  setPanelTransferRetireSourceHandler(async () => {
    await defaultPanelTransferDeps({
      sshExec: opts.sshExec ?? (async () => ({ code: 1, stdout: "", stderr: "no ssh" })),
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
    }).localExec({
      cmd: [
        "bash",
        "-c",
        "systemd-run --on-active=5s systemctl disable --now vpn-manager.service 2>/dev/null || true",
      ],
      timeoutMs: 30_000,
    });
  });

  app.get("/status", (c) => c.json(statusDto(db)));

  app.get("/role", (c) => {
    const row = getPanelControlPlane(db);
    return c.json({ role: row.role, epoch: row.epoch, isPrimary: isPrimaryPanel(db) });
  });

  app.get("/jobs/:jobId", (c) => {
    const jobId = c.req.param("jobId");
    const job = getPanelTransferJob(jobId);
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json(job);
  });

  app.post("/jobs/:jobId/acknowledge-retire", async (c) => {
    const jobId = c.req.param("jobId");
    await acknowledgePanelTransferJobRetire(jobId);
    const job = getPanelTransferJob(jobId);
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({ ok: true, job });
  });

  app.post("/preflight", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    let body: {
      targetProfileId?: number;
      targetPanelHost?: string;
      targetPanelPort?: number;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const targetProfileId = Number(body.targetProfileId);
    if (!Number.isInteger(targetProfileId) || targetProfileId <= 0) {
      return c.json({ error: "targetProfileId is required" }, 400);
    }
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const result = await runPanelTransferPreflight(db, deps, {
      targetProfileId,
      targetPanelHost: body.targetPanelHost,
      targetPanelPort: body.targetPanelPort,
    });
    return c.json(result);
  });

  app.post("/execute", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    let body: {
      targetProfileId?: number;
      conflictStrategy?: "abort" | "backup_and_replace";
      targetPanelHost?: string;
      targetPanelPort?: number;
      retireSource?: boolean;
      updateMgmtTunnels?: boolean;
      bootstrapMissingDeps?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const targetProfileId = Number(body.targetProfileId);
    if (!Number.isInteger(targetProfileId) || targetProfileId <= 0) {
      return c.json({ error: "targetProfileId is required" }, 400);
    }
    if (panelTransferJobBusy()) {
      return c.json({ code: "PANEL_TRANSFER_BUSY", error: "Another panel transfer job is running" }, 409);
    }
    const settings = getAppSettings(db);
    const slug = normalizeWebBasePathSlug(settings.webBasePath);
    const fromReq = publicPanelUrlFromRequest(c.req.raw.headers, slug);
    if (fromReq) {
      try {
        setPrimaryPublicPanelUrl(db, fromReq);
      } catch {
        /* ignore */
      }
    }
    const preflightDeps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const preflight = await runPanelTransferPreflight(db, preflightDeps, {
      targetProfileId,
      targetPanelHost: body.targetPanelHost,
      targetPanelPort: body.targetPanelPort,
    });
    if (preflight.existingPanel.detected && body.conflictStrategy !== "backup_and_replace") {
      return c.json(
        {
          code: "EXISTING_PANEL_DETECTED",
          error: "Target already has a panel install; choose backup_and_replace or abort",
          preflight,
        },
        409,
      );
    }
    if (
      !preflight.ok ||
      preflight.checks.some((c) => c.status === "fail" && c.id !== "existing_panel")
    ) {
      return c.json({ code: "PREFLIGHT_FAILED", preflight }, 409);
    }
    const jobId = beginPanelTransferJob("transfer");
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
      onStepRecorded: (step) => pushPanelTransferJobStep(jobId, step),
    });
    void (async () => {
      try {
        const result = await executePanelTransfer(db, deps, {
          targetProfileId,
          conflictStrategy: body.conflictStrategy,
          targetPanelHost: body.targetPanelHost,
          targetPanelPort: body.targetPanelPort,
          retireSource: body.retireSource !== false,
          deferRetireSource: body.retireSource !== false,
          updateMgmtTunnels: body.updateMgmtTunnels,
          bootstrapMissingDeps: body.bootstrapMissingDeps,
        });
        const deferRetire = result.ok && body.retireSource !== false;
        finishPanelTransferJob(jobId, result, result.ok, result.ok ? undefined : result.detail, {
          pendingRetireSource: deferRetire,
        });
      } catch (e) {
        failPanelTransferJob(jobId, e instanceof Error ? e.message : String(e));
      }
    })();
    return c.json({ jobId, status: "running" }, 202);
  });

  app.post("/standby/configure", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    let body: {
      targetProfileId?: number;
      targetPanelHost?: string;
      targetPanelPort?: number;
      conflictStrategy?: "abort" | "backup_and_replace";
      bootstrapMissingDeps?: boolean;
      primaryPanelUrl?: string;
      syncIntervalMin?: number;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const targetProfileId = Number(body.targetProfileId);
    if (!Number.isInteger(targetProfileId) || targetProfileId <= 0) {
      return c.json({ error: "targetProfileId is required" }, 400);
    }
    if (panelTransferJobBusy()) {
      return c.json({ code: "PANEL_TRANSFER_BUSY", error: "Another panel transfer job is running" }, 409);
    }
    const fromReq = publicPanelUrlFromRequest(
      c.req.raw.headers,
      normalizeWebBasePathSlug(getAppSettings(db).webBasePath),
    );
    if (fromReq) {
      try {
        setPrimaryPublicPanelUrl(db, fromReq);
      } catch {
        /* ignore */
      }
    }
    const jobId = beginPanelTransferJob("standby_configure");
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
      onStepRecorded: (step) => pushPanelTransferJobStep(jobId, step),
    });
    void (async () => {
      try {
        const result = await configureStandbyMirror(db, deps, {
          targetProfileId,
          targetPanelHost: body.targetPanelHost,
          targetPanelPort: body.targetPanelPort,
          conflictStrategy: body.conflictStrategy,
          bootstrapMissingDeps: body.bootstrapMissingDeps,
          primaryPanelUrl: body.primaryPanelUrl ?? fromReq ?? undefined,
          syncIntervalMin: body.syncIntervalMin,
        });
        finishPanelTransferJob(jobId, result, result.ok, result.ok ? undefined : result.detail);
      } catch (e) {
        failPanelTransferJob(jobId, e instanceof Error ? e.message : String(e));
      }
    })();
    return c.json({ jobId, status: "running" }, 202);
  });

  app.delete("/standby/:targetProfileId", (c) => {
    if (!isPrimaryPanel(db)) {
      return c.json({ error: "Only primary panel can unlink standby mirror" }, 400);
    }
    const targetProfileId = Number(c.req.param("targetProfileId"));
    if (!Number.isInteger(targetProfileId) || targetProfileId <= 0) {
      return c.json({ error: "Invalid targetProfileId" }, 400);
    }
    unlinkStandbyMirror(db, targetProfileId);
    return c.json({ ok: true, standbyMirror: standbyMirrorFromRow(getPanelControlPlane(db)) });
  });

  app.delete("/standby", (c) => {
    if (!isPrimaryPanel(db)) {
      return c.json({ error: "Only primary panel can unlink standby mirror" }, 400);
    }
    const q = c.req.query("targetProfileId");
  if (q != null && q !== "") {
      const targetProfileId = Number(q);
      if (!Number.isInteger(targetProfileId) || targetProfileId <= 0) {
        return c.json({ error: "Invalid targetProfileId" }, 400);
      }
      unlinkStandbyMirror(db, targetProfileId);
    } else {
      unlinkStandbyMirror(db);
    }
    return c.json({ ok: true, standbyMirror: standbyMirrorFromRow(getPanelControlPlane(db)) });
  });

  app.post("/standby/sync-now", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    if (panelTransferJobBusy()) {
      return c.json({ code: "PANEL_TRANSFER_BUSY", error: "Another panel transfer job is running" }, 409);
    }
    const fromReq = publicPanelUrlFromRequest(
      c.req.raw.headers,
      normalizeWebBasePathSlug(getAppSettings(db).webBasePath),
    );
    if (fromReq) {
      try {
        setPrimaryPublicPanelUrl(db, fromReq);
      } catch {
        /* ignore */
      }
    }
    if (!isPrimaryPanel(db)) {
      return c.json({ error: "Standby sync requires primary role" }, 400);
    }
    let syncBody: { targetProfileId?: number } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) syncBody = JSON.parse(text) as { targetProfileId?: number };
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const jobId = beginPanelTransferJob("standby_configure");
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
      onStepRecorded: (step) => pushPanelTransferJobStep(jobId, step),
    });
    void (async () => {
      try {
        const result = await syncStandbySnapshotOnce(db, deps, {
          targetProfileId: syncBody.targetProfileId,
        });
        finishPanelTransferJob(jobId, result, result.ok, result.ok ? undefined : result.error);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        failPanelTransferJob(jobId, detail);
      }
    })();
    return c.json({ jobId, status: "running" }, 202);
  });

  app.post("/standby/switch-primary", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    if (panelTransferJobBusy()) {
      return c.json({ code: "PANEL_TRANSFER_BUSY", error: "Another panel transfer job is running" }, 409);
    }
    let switchBody: { targetProfileId?: number } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) switchBody = JSON.parse(text) as { targetProfileId?: number };
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const jobId = beginPanelTransferJob("switch_primary");
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    void (async () => {
      try {
        const result = await switchPrimaryToStandby(
          db,
          {
            ...deps,
            onStepRecorded: (step) => pushPanelTransferJobStep(jobId, step),
          },
          { targetProfileId: switchBody.targetProfileId },
        );
        finishPanelTransferJob(jobId, result, result.ok, result.ok ? undefined : result.detail);
      } catch (e) {
        failPanelTransferJob(jobId, e instanceof Error ? e.message : String(e));
      }
    })();
    return c.json({ jobId, status: "running" }, 202);
  });

  app.post("/promote", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    if (panelTransferJobBusy()) {
      return c.json({ code: "PANEL_TRANSFER_BUSY", error: "Another panel transfer job is running" }, 409);
    }
    if (isPrimaryPanel(db)) {
      return c.json({ code: "ALREADY_PRIMARY", error: "Panel is already primary" }, 409);
    }
    let body: { instanceId?: string } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { instanceId?: string };
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const jobId = beginPanelTransferJob("promote");
    const panelBeforePromote = getPanelControlPlane(db);
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
      onStepRecorded: (step) => pushPanelTransferJobStep(jobId, step),
    });
    void (async () => {
      try {
        const promoted = await promoteStandbyPanel(db, deps, {
          instanceId: body.instanceId,
          jobId,
        });
        recordLastPromote(db, {
          at: new Date().toISOString(),
          jobId,
          durationMs: promoted.durationMs,
          steps: promoted.steps,
          panelInstanceId: promoted.after.instance_id,
          panelEpoch: promoted.after.epoch,
          status: "ok",
          result: {
            stampResults: promoted.stampResults,
            repoint: promoted.repoint,
            warnings: promoted.warnings,
            dnsReminders: promoted.dnsReminders,
            previousEpoch: promoted.before.epoch,
            epoch: promoted.after.epoch,
          },
        });
        finishPanelTransferJob(
          jobId,
          {
            ...statusDto(db),
            stampResults: promoted.stampResults,
            repoint: promoted.repoint,
            warnings: promoted.warnings,
            dnsReminders: promoted.dnsReminders,
            previousEpoch: promoted.before.epoch,
          },
          true,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        failPanelTransferJob(jobId, msg);
        const failed = getPanelTransferJob(jobId);
        const startedMs = failed?.startedAt ? Date.parse(failed.startedAt) : Date.now();
        recordLastPromote(db, {
          at: new Date().toISOString(),
          jobId,
          durationMs: Math.max(0, Date.now() - startedMs),
          steps: failed?.steps ?? [],
          panelInstanceId: panelBeforePromote.instance_id,
          panelEpoch: panelBeforePromote.epoch,
          status: "fail",
          result: { error: msg, warnings: [] },
        });
      }
    })();
    return c.json({ jobId, status: "running" }, 202);
  });

  app.post("/last-promote/dismiss", async (c) => {
    let body: { jobId?: string } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { jobId?: string };
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    if (!body.jobId?.trim()) {
      return c.json({ error: "jobId is required" }, 400);
    }
    const dismissed = dismissLastPromote(db, body.jobId.trim());
    if (!dismissed) {
      return c.json({ error: "No matching last promote to dismiss" }, 404);
    }
    return c.json({ ok: true });
  });

  return app;
}