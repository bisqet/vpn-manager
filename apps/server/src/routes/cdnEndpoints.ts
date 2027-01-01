import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { decryptSshCredential } from "../vpn/sshCredential";
import { sni443FrontOptsForProfile } from "../relay/sni443/frontAware";
import {
  configureOriginLocalPlan,
  type ConfigureOriginResult,
} from "../cdnEndpoints/configureOrigin";
import {
  createCdnEndpoint,
  deleteCdnEndpoint,
  getCdnEndpointRow,
  listCdnEndpointRows,
  ensureCdnEndpointVlessenc,
  patchCdnEndpoint,
} from "../cdnEndpoints/db";
import { toCdnEndpointDto } from "../cdnEndpoints/dto";
import { persistCdnEndpointTest, runCdnEndpointTest } from "../cdnEndpoints/testEndpoint";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import type { SshExecFn } from "../vpn/sshExec";

export type CdnEndpointsRoutesOptions = {
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
};

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function parseId(raw: string): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

export function cdnEndpointsRoutes(db: Database, opts: CdnEndpointsRoutesOptions): Hono {
  const app = new Hono();

  app.get("/", (c) => {
    const rows = listCdnEndpointRows(db);
    return c.json({ endpoints: rows.map((r) => toCdnEndpointDto(db, r)) });
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    try {
      const row = createCdnEndpoint(db, body);
      return c.json({ endpoint: toCdnEndpointDto(db, row) }, 201);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Invalid request";
      return c.json({ error: msg }, 400);
    }
  });

  app.patch("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    try {
      const row = patchCdnEndpoint(db, id, body);
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ endpoint: toCdnEndpointDto(db, row) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Invalid request";
      return c.json({ error: msg }, 400);
    }
  });

  app.delete("/:id", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const force = c.req.query("force") === "true" || c.req.query("force") === "1";
    const result = deleteCdnEndpoint(db, id, force);
    if (!result.ok) {
      return c.json({ error: result.reason }, 409);
    }
    return c.json({ ok: true });
  });

  app.post("/:id/configure-origin", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    let row = getCdnEndpointRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);
    row = ensureCdnEndpointVlessenc(db, id) ?? row;

    const profile = db
      .query<
        {
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?`,
      )
      .get(row.origin_profile_id);
    if (!profile) return c.json({ error: "origin profile not found" }, 404);

    const sni443Front = sni443FrontOptsForProfile(db, row.origin_profile_id);
    const plan = configureOriginLocalPlan(row, profile.host, sni443Front);
    const steps: ConfigureOriginResult["steps"] = [];

    if (!opts.sshExec) {
      return c.json({
        ok: false,
        steps: [{ id: "ssh", ok: false, detail: "SSH not configured on API server" }],
        error: "SSH not configured",
        manualFallbackNginx: plan.manualNginx,
      } satisfies ConfigureOriginResult);
    }

    const credential = await decryptSshCredential(
      opts.masterKey,
      profile.ssh_password_ciphertext,
      profile.ssh_password_nonce,
    );
    const endpoint = await resolveProfileSshEndpoint(db, row.origin_profile_id, {
      host: profile.host,
      port: profile.ssh_port,
    });
    try {
      await assertCanMutateProfile(db, opts.masterKey, opts.sshExec, row.origin_profile_id);
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      throw e;
    }
    const sshResult = await opts.sshExec({
      host: endpoint.host,
      port: endpoint.port,
      user: profile.ssh_user,
      credential,
      timeoutMs: 300_000,
      remoteScript: plan.script,
    });
    steps.push({
      id: "remote_apply",
      ok: sshResult.code === 0,
      detail: sshResult.code === 0 ? "origin configured" : sshResult.stderr || sshResult.stdout,
    });

    if (sshResult.code !== 0) {
      return c.json({
        ok: false,
        steps,
        error: sshResult.stderr || sshResult.stdout || "configure-origin failed",
        manualFallbackNginx: plan.manualNginx,
      } satisfies ConfigureOriginResult);
    }

    return c.json({ ok: true, steps } satisfies ConfigureOriginResult);
  });

  app.post("/:id/test", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = getCdnEndpointRow(db, id);
    if (!row) return c.json({ error: "not found" }, 404);

    let sshTarget: {
      host: string;
      port: number;
      user: string;
      credential: import("../vpn/sshCredential").DecodedSshCredential;
    } | null = null;
    if (opts.sshExec) {
      const profile = db
        .query<
          {
            host: string;
            ssh_port: number;
            ssh_user: string;
            ssh_password_ciphertext: Uint8Array;
            ssh_password_nonce: Uint8Array;
          },
          [number]
        >(
          `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?`,
        )
        .get(row.origin_profile_id);
      if (profile) {
        const credential = await decryptSshCredential(
          opts.masterKey,
          profile.ssh_password_ciphertext,
          profile.ssh_password_nonce,
        );
        const ep = await resolveProfileSshEndpoint(db, row.origin_profile_id, {
          host: profile.host,
          port: profile.ssh_port,
        });
        sshTarget = {
          host: ep.host,
          port: ep.port,
          user: profile.ssh_user,
          credential,
        };
      }
    }

    const result = await runCdnEndpointTest({ row, sshExec: opts.sshExec, sshTarget });
    persistCdnEndpointTest(db, id, result);
    return c.json(result);
  });

  return app;
}