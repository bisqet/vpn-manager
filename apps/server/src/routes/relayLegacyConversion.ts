import type { Context } from "hono";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import { PanelFencedError } from "../panel/ownerFence";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import {
  buildConversionDryRun,
  commitConversion,
  conversionStatus,
  rollbackConversion,
  runConversionCleanup,
  stageConversionApply,
  switchConversionSubscription,
  type ConversionRow,
} from "../relay/legacyConversion/service";
import type { SshExecFn } from "../vpn/sshExec";

type Options = { masterKey: Uint8Array; sshExec?: SshExecFn };

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function loadRow(db: Database, id: number): ConversionRow | null {
  return db
    .query<ConversionRow, [number]>(
      `SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, last_apply_at
       FROM relay_pairs WHERE id = ?`,
    )
    .get(id);
}

function assertPrimary(db: Database): void {
  if (!isPrimaryPanel(db)) {
    throw new PanelFencedError({
      localEpoch: 0,
      remoteEpoch: 0,
      remoteInstanceId: "local",
      message: "Legacy conversion requires primary panel",
    });
  }
}

/** Map panel fence errors; otherwise return JSON `{ error }` with a valid HTTP status. */
export function mapLegacyConversionRouteError(c: Context, e: unknown): Response {
  const fenced = mapPanelFenceError(c, e);
  if (fenced) return fenced;
  const msg = e instanceof Error ? e.message : String(e);
  console.error("[legacy-conversion]", msg);
  const clientErr =
    /invalid|not a legacy|already|not found|no conversion|blocked|requires primary|ssh_not/i.test(msg);
  return c.json({ error: msg }, clientErr ? 400 : 500);
}

export function legacyConversionRoutes(db: Database, opts: Options): Hono {
  const app = new Hono();

  app.get("/:id/convert-to-isolated/status", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = loadRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    const { relayPairConfigSchema } = await import("../relay/types");
    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    return c.json({ conversion: conversionStatus(config) });
  });

  app.post("/:id/convert-to-isolated", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const dryRun = c.req.query("dryRun") === "1" || c.req.query("dryRun") === "true";
    const row = loadRow(db, id);
    if (!row || !row.secrets_ciphertext || !row.secrets_nonce) {
      return c.json({ error: "not found" }, 404);
    }
    try {
      assertPrimary(db);
      if (dryRun) {
        const preview = await withRelayPairMutationLock(id, () =>
          buildConversionDryRun({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec }),
        );
        return c.json({ dryRun: true, preview });
      }
      const config = await withRelayPairMutationLock(id, () =>
        commitConversion({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec }),
      );
      return c.json({ committed: true, conversion: conversionStatus(config) });
    } catch (e) {
      return mapLegacyConversionRouteError(c, e);
    }
  });

  app.post("/:id/convert-to-isolated/stage", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = loadRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    if (!opts.sshExec) return c.json({ error: "ssh_not_configured" }, 503);
    try {
      assertPrimary(db);
      const result = await withRelayPairMutationLock(id, () =>
        stageConversionApply({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec! }),
      );
      return c.json({ staged: true, ...result });
    } catch (e) {
      return mapLegacyConversionRouteError(c, e);
    }
  });

  app.post("/:id/convert-to-isolated/switch-subscription", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = loadRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    try {
      assertPrimary(db);
      if (!opts.sshExec) return c.json({ error: "ssh_not_configured" }, 503);
      await withRelayPairMutationLock(id, () =>
        switchConversionSubscription({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec! }),
      );
      return c.json({ switched: true });
    } catch (e) {
      return mapLegacyConversionRouteError(c, e);
    }
  });

  app.post("/:id/convert-to-isolated/cleanup", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const force = c.req.query("force") === "1" || c.req.query("force") === "true";
    const row = loadRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    if (!opts.sshExec) return c.json({ error: "ssh_not_configured" }, 503);
    try {
      assertPrimary(db);
      await withRelayPairMutationLock(id, () =>
        runConversionCleanup({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec!, force }),
      );
      return c.json({ cleaned: true });
    } catch (e) {
      return mapLegacyConversionRouteError(c, e);
    }
  });

  app.post("/:id/convert-to-isolated/rollback", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = loadRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    try {
      assertPrimary(db);
      await withRelayPairMutationLock(id, () =>
        rollbackConversion({ db, masterKey: opts.masterKey, row, sshExec: opts.sshExec }),
      );
      return c.json({ rolledBack: true });
    } catch (e) {
      return mapLegacyConversionRouteError(c, e);
    }
  });

  return app;
}