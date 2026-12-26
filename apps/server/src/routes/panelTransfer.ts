import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import {
  getPanelControlPlane,
  isPrimaryPanel,
  parseLastTransfer,
  standbyMirrorFromRow,
} from "../panel/controlPlaneDb";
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
import type { SshExecFn } from "../vpn/sshExec";

export type PanelTransferRouteOptions = {
  masterKey: Uint8Array;
  databasePath: string;
  sshExec?: SshExecFn;
};

function statusDto(db: Database) {
  const row = getPanelControlPlane(db);
  return {
    instanceId: row.instance_id,
    role: row.role,
    epoch: row.epoch,
    standbySourceUrl: row.standby_source_url,
    lastFencedAt: row.last_fenced_at,
    lastFencedReason: row.last_fenced_reason,
    lastTransfer: parseLastTransfer(row.last_transfer_json),
    standbyMirror: standbyMirrorFromRow(row),
  };
}

export function panelTransferRoutes(db: Database, opts: PanelTransferRouteOptions): Hono {
  const app = new Hono();

  app.get("/status", (c) => c.json(statusDto(db)));

  app.get("/role", (c) => {
    const row = getPanelControlPlane(db);
    return c.json({ role: row.role, epoch: row.epoch, isPrimary: isPrimaryPanel(db) });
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
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const result = await executePanelTransfer(db, deps, {
      targetProfileId,
      conflictStrategy: body.conflictStrategy,
      targetPanelHost: body.targetPanelHost,
      targetPanelPort: body.targetPanelPort,
      retireSource: body.retireSource,
      updateMgmtTunnels: body.updateMgmtTunnels,
      bootstrapMissingDeps: body.bootstrapMissingDeps,
    });
    if (!result.ok) {
      if (result.code === "EXISTING_PANEL_DETECTED") {
        return c.json({ code: result.code, preflight: result.preflight, steps: result.steps }, 409);
      }
      return c.json(
        {
          code: result.code,
          detail: result.detail,
          preflight: result.preflight,
          steps: result.steps,
        },
        result.code === "PREFLIGHT_FAILED" ? 400 : 400,
      );
    }
    return c.json({
      ok: true,
      newPanelUrl: result.newPanelUrl,
      dnsReminders: result.dnsReminders,
      steps: result.steps,
      preflight: result.preflight,
    });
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
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const result = await configureStandbyMirror(db, deps, {
      targetProfileId,
      targetPanelHost: body.targetPanelHost,
      targetPanelPort: body.targetPanelPort,
      conflictStrategy: body.conflictStrategy,
      bootstrapMissingDeps: body.bootstrapMissingDeps,
      primaryPanelUrl: body.primaryPanelUrl,
      syncIntervalMin: body.syncIntervalMin,
    });
    if (!result.ok) {
      if (result.code === "EXISTING_PANEL_DETECTED") {
        return c.json({ code: result.code, detail: result.detail, steps: result.steps }, 409);
      }
      return c.json({ code: result.code, detail: result.detail, steps: result.steps }, 400);
    }
    return c.json(result);
  });

  app.delete("/standby", (c) => {
    if (!isPrimaryPanel(db)) {
      return c.json({ error: "Only primary panel can unlink standby mirror" }, 400);
    }
    unlinkStandbyMirror(db);
    return c.json({ ok: true, standbyMirror: null });
  });

  app.post("/standby/sync-now", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    if (!isPrimaryPanel(db)) {
      return c.json({ error: "Standby sync requires primary role" }, 400);
    }
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const result = await syncStandbySnapshotOnce(db, deps);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/standby/switch-primary", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    const deps = defaultPanelTransferDeps({
      sshExec: opts.sshExec,
      databasePath: opts.databasePath,
      masterKey: opts.masterKey,
      copyFileToRemote: buildCopyFileToRemoteViaSsh(opts.sshExec),
    });
    const result = await switchPrimaryToStandby(db, deps);
    if (!result.ok) {
      return c.json(result, 400);
    }
    return c.json(result);
  });

  app.post("/promote", async (c) => {
    if (!opts.sshExec) {
      return c.json({ error: "SSH is not enabled for this panel" }, 400);
    }
    let body: { instanceId?: string } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as { instanceId?: string };
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const promoted = await promoteStandbyPanel(db, {
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
      instanceId: body.instanceId,
    });
    return c.json({
      ...statusDto(db),
      stampResults: promoted.stampResults,
      previousEpoch: promoted.before.epoch,
    });
  });

  return app;
}