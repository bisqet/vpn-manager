import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import { getVpnProfileRow } from "../panel/profileSshConn";
import type { Env } from "../env";
import type { SshExecFn } from "../vpn/sshExec";
import { applyHostNethealOnServer, fetchHostNethealStatus } from "../vpn/hostNethealApply";

function parseId(idParam: string): number | null {
  const id = Number(idParam);
  if (!Number.isInteger(id) || id < 1) return null;
  return id;
}

export function serversHostNethealRoutes(
  db: Database,
  env: Pick<Env, "masterKey">,
  opts: { sshExec?: SshExecFn },
) {
  const app = new Hono();

  app.get("/:id/host-netheal/status", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!getVpnProfileRow(db, id)) return c.json({ error: "not found" }, 404);
    if (!opts.sshExec) {
      return c.json({ timerActive: false, journalLines: [], note: "sshExec not configured" });
    }
    try {
      const status = await fetchHostNethealStatus({
        db,
        masterKey: env.masterKey,
        profileId: id,
        sshExec: opts.sshExec,
      });
      return c.json(status);
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg, timerActive: false, journalLines: [] }, 502);
    }
  });

  app.post("/:id/host-netheal/apply", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!getVpnProfileRow(db, id)) return c.json({ error: "not found" }, 404);
    if (!opts.sshExec) {
      return c.json(
        {
          ok: false,
          changedInterfacesFile: false,
          interfaces: [],
          timerActive: false,
          log: "sshExec not configured",
        },
        503,
      );
    }
    try {
      const result = await applyHostNethealOnServer({
        db,
        masterKey: env.masterKey,
        profileId: id,
        sshExec: opts.sshExec,
      });
      const status = result.ok ? 200 : 500;
      return c.json(result, status);
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      const msg = e instanceof Error ? e.message : String(e);
      return c.json(
        {
          ok: false,
          changedInterfacesFile: false,
          interfaces: [],
          timerActive: false,
          log: msg,
        },
        500,
      );
    }
  });

  return app;
}