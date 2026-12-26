import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import {
  getPanelControlPlane,
  isPrimaryPanel,
  parseLastTransfer,
} from "../panel/controlPlaneDb";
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