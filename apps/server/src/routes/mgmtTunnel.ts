import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import {
  MGMT_BRIDGE_UNINSTALL_COMMAND,
  buildMgmtTunnelSetupGuide,
  renderCdnNginxLocationSnippet,
  renderMgmtBootstrapInlineCommand,
  renderMgmtBridgeBootstrapScript,
} from "../vpn/mgmtTunnelConfig";
import type { MgmtTunnelPanelSettings, ProfileMgmtTunnelRow } from "../vpn/mgmtTunnelDb";
import {
  consumeMgmtTunnelBootstrapToken,
  createMgmtTunnelBootstrapToken,
  DEFAULT_MGMT_CDN_ORIGIN_PORT,
  DEFAULT_MGMT_REALITY_PORT,
  DEFAULT_MGMT_REALITY_SNI,
  disableProfileMgmtTunnel,
  ensureMgmtTunnelPanelSettings,
  getProfileMgmtTunnel,
  toProfileMgmtTunnelDto,
  updateMgmtTunnelPanelDefaults,
  upsertProfileMgmtTunnel,
} from "../vpn/mgmtTunnelDb";
import { buildMgmtTunnelCdnWarningPayload } from "../vpn/mgmtTunnelCdnOrigin";
import {
  ensurePanelCdnPathPersisted,
  MGMT_CDN_WS_PATH_CONFLICT_CODE,
  normalizeCdnPath,
  resolveCdnWsTunnelPath,
  validateMgmtCdnPathStructure,
} from "../vpn/mgmtTunnelCdnPath";
import { applyMgmtTunnelCdnNginx } from "../vpn/mgmtTunnelNginxApply";
import {
  applyMgmtTunnelPortal,
  type LocalExecFn,
} from "../vpn/mgmtTunnelPortalApply";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import type { SshExecFn } from "../vpn/sshExec";

export type MgmtTunnelRoutesOptions = {
  masterKey: Uint8Array;
  localExec?: LocalExecFn;
  sshExec?: SshExecFn;
  resolveSshExec?: () => SshExecFn | undefined;
};

const hostSchema = z
  .string()
  .trim()
  .min(1, "Host is required")
  .max(255)
  .refine((v) => !/\s/.test(v) && !v.includes("://") && !v.includes("/"), {
    message: "Enter a hostname or IP without scheme or path",
  });

const cdnPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .superRefine((v, ctx) => {
    const path = v.startsWith("/") ? v : `/${v}`;
    const err = validateMgmtCdnPathStructure(path);
    if (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }
  });

const upsertMgmtTunnelSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("vless-reality"),
    panelHost: hostSchema,
    realityPort: z.number().int().min(1).max(65535).optional(),
    realitySni: hostSchema.optional(),
  }),
  z.object({
    mode: z.literal("cdn-ws"),
    cdnDomain: hostSchema,
    cdnPath: cdnPathSchema.optional(),
    cdnOriginPort: z.number().int().min(1024).max(65535).optional(),
    panelHost: hostSchema.optional(),
  }),
]);

function parseId(idParam: string): number | null {
  const id = Number(idParam);
  if (!Number.isInteger(id) || id < 1) return null;
  return id;
}

function getProfileBasic(db: Database, id: number): { id: number; label: string; host: string; ssh_port: number } | null {
  return (
    db
      .query<{ id: number; label: string; host: string; ssh_port: number }, [number]>(
        "SELECT id, label, host, ssh_port FROM vpn_profiles WHERE id = ?",
      )
      .get(id) ?? null
  );
}

function deriveBootstrapBaseUrl(c: Context, fallbackHost?: string | null): string {
  const reqUrl = new URL(c.req.url);
  const protoHeader = (c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim();
  const proto = protoHeader || reqUrl.protocol.replace(":", "") || "https";
  const hostHeader = (c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "").split(",")[0]?.trim();
  const isLoopback =
    !hostHeader ||
    hostHeader.startsWith("127.0.0.1") ||
    hostHeader.startsWith("localhost") ||
    hostHeader.startsWith("[::1]");

  if (!isLoopback) {
    return `${proto}://${hostHeader}`;
  }
  const host = (fallbackHost ?? "").trim() || hostHeader || "127.0.0.1";
  return `${proto}://${host}`;
}

function buildBootstrapOneLiner(bootstrapUrl: string): string {
  return `curl -fsSL "${bootstrapUrl}" | sudo bash`;
}

function panelPublicHostFromRequest(c: Context, tunnel: ProfileMgmtTunnelRow | null, panel: MgmtTunnelPanelSettings): string {
  const fallback =
    tunnel?.mode === "cdn-ws"
      ? tunnel.panel_host || tunnel.cdn_domain
      : tunnel?.panel_host;
  const base = deriveBootstrapBaseUrl(c, fallback);
  try {
    const host = new URL(base).hostname.trim();
    if (host) return host;
  } catch {
    // fall through
  }
  return (tunnel?.panel_host || panel.panelHost || "").trim();
}

function resolveSetupGuide(
  c: Context,
  profile: { label: string; host: string; ssh_port: number },
  panel: MgmtTunnelPanelSettings,
  tunnel: ProfileMgmtTunnelRow | null,
  cdnPath: string,
  cdnOriginPort: number,
) {
  const host = panelPublicHostFromRequest(c, tunnel, panel);
  const panelPublicHost = (tunnel?.panel_host || panel.panelHost || host).trim() || host;
  return buildMgmtTunnelSetupGuide({
    profile,
    panel,
    tunnel,
    panelPublicHost,
    cdnPath,
    cdnOriginPort,
  });
}

async function mgmtTunnelCdnExtras(
  db: Database,
  cdnDomain: string | null | undefined,
) {
  return buildMgmtTunnelCdnWarningPayload(db, { cdnDomain });
}

function buildBootstrapArtifacts(args: {
  c: Context;
  tunnel: ProfileMgmtTunnelRow;
  profile: { ssh_port: number };
  panel: MgmtTunnelPanelSettings;
  token: { rawToken: string; expiresAt: string };
}) {
  const { tunnel } = args;
  const baseUrl = deriveBootstrapBaseUrl(
    args.c,
    tunnel.mode === "cdn-ws" ? (tunnel.panel_host || tunnel.cdn_domain) : tunnel.panel_host,
  );
  const bootstrapUrl = `${baseUrl}/api/mgmt-tunnel/bootstrap/${args.token.rawToken}`;
  const inlineScript = renderMgmtBridgeBootstrapScript({
    tunnel,
    sshPort: args.profile.ssh_port,
    panel: args.panel,
  });

  return {
    bootstrapToken: args.token.rawToken,
    bootstrapUrl,
    bootstrapCommand: buildBootstrapOneLiner(bootstrapUrl),
    inlineScript,
    inlineCommand: renderMgmtBootstrapInlineCommand(inlineScript),
    bootstrapExpiresAt: args.token.expiresAt,
  };
}

export function profileMgmtTunnelRoutes(db: Database, opts: MgmtTunnelRoutesOptions) {
  const app = new Hono();

  app.get("/:id/mgmt-tunnel", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "Invalid profile id" }, 400);

    const profile = getProfileBasic(db, id);
    if (!profile) return c.json({ error: "Profile not found" }, 404);

    const panel = await ensureMgmtTunnelPanelSettings(db, opts.masterKey);
    const tunnel = getProfileMgmtTunnel(db, id);

    const panelCdnPath = await ensurePanelCdnPathPersisted(db, opts.masterKey);
    const effectiveCdnPath = normalizeCdnPath(panelCdnPath);
    const effectiveCdnOriginPort =
      tunnel?.cdn_origin_port ?? panel.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT;

    const cdnExtras = await mgmtTunnelCdnExtras(db, tunnel?.cdn_domain);

    return c.json({
      profile: { id: profile.id, label: profile.label, host: profile.host, sshPort: profile.ssh_port },
      tunnel: tunnel ? toProfileMgmtTunnelDto(tunnel) : null,
      panelDefaults: {
        panelHost: panel.panelHost,
        realityPort: panel.realityPort,
        realitySni: panel.realitySni,
        realityPublicKey: panel.realityPublicKey,
        realityShortId: panel.realityShortId,
        cdnOriginPort: panel.cdnOriginPort,
        cdnPath: effectiveCdnPath,
      },
      nginxSnippet: renderCdnNginxLocationSnippet({
        cdnPath: effectiveCdnPath,
        originPort: effectiveCdnOriginPort,
      }),
      uninstallCommand: MGMT_BRIDGE_UNINSTALL_COMMAND,
      setupGuide: resolveSetupGuide(c, profile, panel, tunnel, effectiveCdnPath, effectiveCdnOriginPort),
      ...cdnExtras,
    });
  });

  app.post("/:id/mgmt-tunnel", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "Invalid profile id" }, 400);

    const profile = getProfileBasic(db, id);
    if (!profile) return c.json({ error: "Profile not found" }, 404);

    const sshExec = opts.resolveSshExec?.() ?? opts.sshExec;
    if (sshExec) {
      try {
        await assertCanMutateProfile(db, opts.masterKey, sshExec, id);
      } catch (e) {
        const fenced = mapPanelFenceError(c, e);
        if (fenced) return fenced;
        throw e;
      }
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON payload" }, 400);
    }

    const parsed = upsertMgmtTunnelSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid management tunnel payload", details: parsed.error.flatten() },
        400,
      );
    }

    const panel = await ensureMgmtTunnelPanelSettings(db, opts.masterKey);
    const data = parsed.data;

    let tunnelRow;
    if (data.mode === "vless-reality") {
      const realityPort = data.realityPort ?? panel.realityPort ?? DEFAULT_MGMT_REALITY_PORT;
      const realitySni = data.realitySni ?? panel.realitySni ?? DEFAULT_MGMT_REALITY_SNI;
      updateMgmtTunnelPanelDefaults(db, {
        panelHost: data.panelHost,
        realityPort,
        realitySni,
      });
      tunnelRow = upsertProfileMgmtTunnel(db, {
        profileId: id,
        mode: "vless-reality",
        panelHost: data.panelHost,
        realityPort,
        realitySni,
      });
    } else {
      await ensurePanelCdnPathPersisted(db, opts.masterKey);
      const resolved = resolveCdnWsTunnelPath(db, {
        profileId: id,
        requestedPath: data.cdnPath,
      });
      if (!resolved.ok) {
        const status = resolved.code === MGMT_CDN_WS_PATH_CONFLICT_CODE ? 409 : 400;
        return c.json({ error: resolved.error, code: resolved.code }, status);
      }
      const cdnPath = resolved.path;
      const cdnOriginPort = data.cdnOriginPort ?? panel.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT;
      updateMgmtTunnelPanelDefaults(db, {
        ...(data.panelHost ? { panelHost: data.panelHost } : {}),
        cdnOriginPort,
      });
      tunnelRow = upsertProfileMgmtTunnel(db, {
        profileId: id,
        mode: "cdn-ws",
        panelHost: data.panelHost ?? (panel.panelHost || null),
        cdnDomain: data.cdnDomain,
        cdnPath,
        cdnOriginPort,
      });
    }

    const portalApply = await applyMgmtTunnelPortal({
      db,
      masterKey: opts.masterKey,
      localExec: opts.localExec,
    });

    let nginxConfigured = false;
    let nginxError: string | undefined;
    if (tunnelRow.mode === "cdn-ws") {
      const nginxApply = await applyMgmtTunnelCdnNginx({
        cdnPath: normalizeCdnPath(tunnelRow.cdn_path ?? (await ensurePanelCdnPathPersisted(db, opts.masterKey))),
        originPort: tunnelRow.cdn_origin_port ?? panel.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT,
        localExec: opts.localExec,
      });
      nginxConfigured = nginxApply.nginxConfigured;
      nginxError = nginxApply.nginxError;
    }

    const token = createMgmtTunnelBootstrapToken(db, id);
    const bootstrap = buildBootstrapArtifacts({
      c,
      tunnel: tunnelRow,
      profile,
      panel,
      token,
    });

    const cdnExtras =
      tunnelRow.mode === "cdn-ws"
        ? await mgmtTunnelCdnExtras(db, tunnelRow.cdn_domain)
        : { cdnOriginWarning: null as string | null, cdnEndpoints: [] };

    const persistedPanelPath = await ensurePanelCdnPathPersisted(db, opts.masterKey);
    const savedCdnPath =
      tunnelRow.mode === "cdn-ws"
        ? normalizeCdnPath(tunnelRow.cdn_path ?? persistedPanelPath)
        : normalizeCdnPath(persistedPanelPath);

    return c.json({
      tunnel: toProfileMgmtTunnelDto(tunnelRow),
      ...bootstrap,
      nginxSnippet:
        tunnelRow.mode === "cdn-ws"
          ? renderCdnNginxLocationSnippet({
              cdnPath: savedCdnPath,
              originPort: tunnelRow.cdn_origin_port,
            })
          : null,
      uninstallCommand: MGMT_BRIDGE_UNINSTALL_COMMAND,
      setupGuide: resolveSetupGuide(
        c,
        profile,
        panel,
        tunnelRow,
        savedCdnPath,
        tunnelRow.cdn_origin_port ?? panel.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT,
      ),
      portalApply,
      nginxConfigured,
      ...(nginxError ? { nginxError } : {}),
      ...cdnExtras,
    });
  });

  app.post("/:id/mgmt-tunnel/token", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "Invalid profile id" }, 400);

    const profile = getProfileBasic(db, id);
    if (!profile) return c.json({ error: "Profile not found" }, 404);

    const tunnel = getProfileMgmtTunnel(db, id);
    if (!tunnel || tunnel.enabled !== 1 || tunnel.mode === "none") {
      return c.json({ error: "Reverse tunnel is not enabled for this server" }, 409);
    }

    const panel = await ensureMgmtTunnelPanelSettings(db, opts.masterKey);
    const token = createMgmtTunnelBootstrapToken(db, id);
    const bootstrap = buildBootstrapArtifacts({
      c,
      tunnel,
      profile,
      panel,
      token,
    });

    return c.json(bootstrap);
  });

  app.delete("/:id/mgmt-tunnel", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "Invalid profile id" }, 400);

    const profile = getProfileBasic(db, id);
    if (!profile) return c.json({ error: "Profile not found" }, 404);

    const sshExec = opts.resolveSshExec?.() ?? opts.sshExec;
    if (sshExec) {
      try {
        await assertCanMutateProfile(db, opts.masterKey, sshExec, id);
      } catch (e) {
        const fenced = mapPanelFenceError(c, e);
        if (fenced) return fenced;
        throw e;
      }
    }

    disableProfileMgmtTunnel(db, id);
    const portalApply = await applyMgmtTunnelPortal({
      db,
      masterKey: opts.masterKey,
      localExec: opts.localExec,
    });

    return c.json({
      ok: true,
      uninstallCommand: MGMT_BRIDGE_UNINSTALL_COMMAND,
      portalApply,
    });
  });

  return app;
}

export function publicMgmtTunnelBootstrapRoutes(db: Database, opts: { masterKey: Uint8Array }) {
  const app = new Hono();

  app.get("/bootstrap/:token", async (c) => {
    const rawToken = c.req.param("token");
    const consumed = consumeMgmtTunnelBootstrapToken(db, rawToken);
    if (!consumed) {
      return c.text("# Invalid, expired, or already used bootstrap token\n", 404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
    }

    const profile = getProfileBasic(db, consumed.profileId);
    const tunnel = getProfileMgmtTunnel(db, consumed.profileId);
    if (!profile || !tunnel || tunnel.enabled !== 1 || tunnel.mode === "none") {
      return c.text("# Reverse tunnel is not enabled for this server\n", 404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
    }

    const panel = await ensureMgmtTunnelPanelSettings(db, opts.masterKey);
    const script = renderMgmtBridgeBootstrapScript({
      tunnel,
      sshPort: profile.ssh_port,
      panel,
    });

    return c.text(script, 200, {
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Cache-Control": "no-store",
    });
  });

  return app;
}
