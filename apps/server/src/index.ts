import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { Hono } from "hono";
import { upgradeWebSocket, websocket } from "hono/bun";
import { getCookie } from "hono/cookie";
import "./types";
import {
  openDatabase,
  prepareDatabaseForRuntime,
  readOnlyRuntimeEnabled,
  skipStartupWritesEnabled,
} from "./db/client";
import { ensureAutoWebBasePath, getAppSettings } from "./db/appSettings";
import type { Env } from "./env";
import { loadEnv } from "./env";
import { SESSION_COOKIE } from "./auth/cookie";
import { getSessionUserId } from "./auth/session";
import { requireAuth } from "./middleware/auth";
import { standbyGuardMiddleware } from "./middleware/standbyGuard";
import { authRoutes } from "./routes/auth";
import { chainsRoutes } from "./routes/chains";
import { importRoutes } from "./routes/import";
import { profilesRoutes, type ProfilesRoutesOptions } from "./routes/profiles";
import { serversHostNethealRoutes } from "./routes/serversHostNetheal";
import { publicMgmtTunnelBootstrapRoutes } from "./routes/mgmtTunnel";
import { routingRoutes } from "./routes/routing";
import { settingsRoutes } from "./routes/settings";
import { monitoringRoutes } from "./routes/monitoring";
import { startStabilityMonitor } from "./monitoring/stabilityMonitor";
import { startTrafficStatsCollector } from "./relay/relayTrafficCollector";
import { relayRoutes } from "./routes/relay";
import { cdnEndpointsRoutes } from "./routes/cdnEndpoints";
import { cdnDomainsRoutes } from "./routes/cdnDomains";
import { observabilityRoutes } from "./routes/observability";
import { protocolProfilesRoutes } from "./routes/protocolProfiles";
import { startChainSegmentCollector } from "./observability/chainSegmentCollector";
import { startChainOnChainCollector } from "./observability/chainOnChainCollector";
import { publicSubscriptionRoutes, usersRoutes } from "./routes/users";
import { panelTransferRoutes } from "./routes/panelTransfer";
import { isPrimaryPanel } from "./panel/controlPlaneDb";
import { defaultPanelTransferDeps } from "./panel/panelTransfer";
import { buildCopyFileToRemoteViaSsh } from "./panel/panelTransferCopy";
import { startPanelFenceScheduler } from "./panel/panelFenceScheduler";
import { startSubscriptionCertMaintenanceScheduler } from "./panel/subscriptionCertMaintenance";
import { prunePreSwapDbBackups } from "./panel/panelDbSwap";
import { startStandbySyncScheduler } from "./panel/standbySync";
import { enqueueSubscriptionCacheInvalidation } from "./subscriptions/subscriptionCacheInvalidate";
import { buildSshExecUsingSpawn } from "./vpn/sshExec";
import type { SshExecFn } from "./vpn/sshExec";
import {
  DEFAULT_TEST_SECURITY,
  resolveSecurityConfig,
  type ResolvedSecurityConfig,
} from "./security/config";
import { buildCorsMiddleware } from "./security/cors";
import { csrfProtectionMiddleware } from "./security/csrf";
import { securityHeadersMiddleware } from "./security/headers";
import { ipAllowlistMiddleware } from "./security/ipAllowlist";
import { silentNotFound } from "./security/silentNotFound";
import {
  injectSpaBasePath,
  isPublicSpaPath,
  isSpaFallbackPath,
  requestPathToRelative,
  safeStaticFilePath,
  stripMountedWebBasePath,
} from "./security/spa";

// Dev note: set VPN_MANAGER_MASTER_KEY to the base64 of 32 random bytes before starting the server.
export function createApp(
  db: Database,
  env: Pick<Env, "masterKey" | "staticDir"> & { databasePath?: string },
  options?: {
    profiles?: ProfilesRoutesOptions;
    chains?: { sshExec?: SshExecFn };
    relay?: { sshExec?: SshExecFn };
    users?: { sshExec?: SshExecFn };
    panelTransfer?: { sshExec?: SshExecFn };
    security?: ResolvedSecurityConfig;
  },
) {
  prepareDatabaseForRuntime(db, env.masterKey);

  const security = options?.security ?? DEFAULT_TEST_SECURITY;

  const site = new Hono();
  site.use("*", buildCorsMiddleware(security.isProduction));
  site.use(
    "*",
    csrfProtectionMiddleware({
      isProduction: security.isProduction,
      extraAllowedOrigins: security.corsOrigins,
    }),
  );

  const api = new Hono();
  api.route("/auth", authRoutes(db, { masterKey: env.masterKey, security }));
  api.route("/mgmt-tunnel", publicMgmtTunnelBootstrapRoutes(db, { masterKey: env.masterKey }));

  const authed = new Hono();
  authed.use("*", requireAuth(db));
  authed.use("*", standbyGuardMiddleware(db));
  authed.route(
    "/profiles",
    profilesRoutes(db, env, {
      upgradeWebSocket,
      databasePath: env.databasePath,
      ...options?.profiles,
    }),
  );
  authed.route(
    "/servers",
    serversHostNethealRoutes(db, env, {
      sshExec: options?.profiles?.sshExec ?? options?.relay?.sshExec,
    }),
  );
  authed.route(
    "/chains",
    chainsRoutes(db, { masterKey: env.masterKey, sshExec: options?.chains?.sshExec }),
  );
  authed.route("/protocol-profiles", protocolProfilesRoutes(db));
  authed.route("/routing", routingRoutes(db, { masterKey: env.masterKey, sshExec: options?.relay?.sshExec }));
  authed.route("/import", importRoutes(db, env));
  authed.route(
    "/settings",
    settingsRoutes(db, { masterKey: env.masterKey, databasePath: env.databasePath ?? ":memory:" }),
  );
  authed.route(
    "/monitoring",
    monitoringRoutes(db, { databasePath: env.databasePath ?? ":memory:", masterKey: env.masterKey }),
  );
  authed.route(
    "/relay-pairs",
    relayRoutes(db, { masterKey: env.masterKey, sshExec: options?.relay?.sshExec }),
  );
  authed.route(
    "/cdn-endpoints",
    cdnEndpointsRoutes(db, {
      masterKey: env.masterKey,
      sshExec: options?.relay?.sshExec,
    }),
  );
  authed.route("/cdn-domains", cdnDomainsRoutes(db));
  authed.route(
    "/users",
    usersRoutes(db, {
      masterKey: env.masterKey,
      sshExec: options?.users?.sshExec ?? options?.relay?.sshExec,
      webBasePathSlug: security.webBasePathSlug,
    }),
  );
  authed.route("/observability", observabilityRoutes(db, { masterKey: env.masterKey }));
  authed.route(
    "/panel-transfer",
    panelTransferRoutes(db, {
      masterKey: env.masterKey,
      databasePath: env.databasePath ?? ":memory:",
      sshExec: options?.panelTransfer?.sshExec ?? options?.relay?.sshExec,
    }),
  );
  api.route("/", authed);

  site.route("/api", api);
  site.route("/sub", publicSubscriptionRoutes(db, { masterKey: env.masterKey }));

  if (env.staticDir) {
    const staticDir = resolve(env.staticDir);

    site.get("*", async (c) => {
      const relPath = stripMountedWebBasePath(c.req.path, security.webBasePathSlug);
      if (relPath.startsWith("/api")) {
        return c.notFound();
      }

      const requestPath = requestPathToRelative(relPath);
      const filePath = safeStaticFilePath(staticDir, requestPath);
      if (!filePath) {
        return silentNotFound();
      }

      const loginPath = security.webBasePathSlug === "" ? "/login" : `/${security.webBasePathSlug}/login`;
      const isAuthenticated = () => getSessionUserId(db, getCookie(c, SESSION_COOKIE)) !== null;

      const assetFile = Bun.file(filePath);
      if (await assetFile.exists()) {
        if (requestPath === "index.html") {
          if (!isAuthenticated()) {
            return c.redirect(loginPath, 302);
          }
          const html = await assetFile.text();
          return c.html(injectSpaBasePath(html, security.webBasePathSlug));
        }
        return new Response(assetFile);
      }

      if (!isSpaFallbackPath(requestPath)) {
        return silentNotFound();
      }

      if (!isPublicSpaPath(requestPath) && !isAuthenticated()) {
        return c.redirect(loginPath, 302);
      }

      const indexFile = Bun.file(resolve(staticDir, "index.html"));
      if (await indexFile.exists()) {
        const html = await indexFile.text();
        return c.html(injectSpaBasePath(html, security.webBasePathSlug));
      }

      return c.notFound();
    });
  }

  const app = new Hono();
  app.use("*", securityHeadersMiddleware());
  app.use("*", ipAllowlistMiddleware(security.ipAllowlist, security.trustProxy));

  if (security.webBasePathSlug === "") {
    app.route("/", site);
  } else {
    const slug = security.webBasePathSlug;
    app.get(`/${slug}`, (c) => c.redirect(`/${slug}/`, 308));
    app.route(`/${slug}`, site);
    app.route("/sub", publicSubscriptionRoutes(db, { masterKey: env.masterKey }));
    app.route("/api/mgmt-tunnel", publicMgmtTunnelBootstrapRoutes(db, { masterKey: env.masterKey }));
    app.all("*", () => silentNotFound());
  }

  return app;
}

let serverState: { app: Hono; env: Env } | null = null;

function getServerState() {
  if (serverState) {
    return serverState;
  }

  const env = loadEnv();
  const readonly = readOnlyRuntimeEnabled();
  const db = openDatabase(env.databasePath, env.masterKey, { readonly });
  if (!readonly && !skipStartupWritesEnabled()) {
    prunePreSwapDbBackups(env.databasePath);
  }
  ensureAutoWebBasePath(db);
  const appSettings = getAppSettings(db);
  const security = resolveSecurityConfig(db);
  const relaySshExec: SshExecFn | undefined = appSettings.vpnSshEnabled
    ? buildSshExecUsingSpawn()
    : undefined;
  const app = createApp(
    db,
    { masterKey: env.masterKey, staticDir: env.staticDir, databasePath: env.databasePath },
    {
      relay: { sshExec: relaySshExec },
      chains: { sshExec: relaySshExec },
      users: { sshExec: relaySshExec },
      panelTransfer: { sshExec: relaySshExec },
      security,
    },
  );
  serverState = { app, env };
  if (!skipStartupWritesEnabled() && !readonly) {
    void enqueueSubscriptionCacheInvalidation(db, env.masterKey, { allowStandby: true });
  }
  if (process.env.VPN_MANAGER_MONITORING_DISABLED !== "1" && !skipStartupWritesEnabled() && !readonly) {
    void startStabilityMonitor({ db, env: { databasePath: env.databasePath, masterKey: env.masterKey } });
    if (relaySshExec) {
      startTrafficStatsCollector({ db, masterKey: env.masterKey, sshExec: relaySshExec });
      startChainOnChainCollector({ db, masterKey: env.masterKey, sshExec: relaySshExec });
      startSubscriptionCertMaintenanceScheduler({
        db,
        masterKey: env.masterKey,
        sshExec: relaySshExec,
      });
    }
    startChainSegmentCollector({ db });
  }
  if (relaySshExec) {
    startStandbySyncScheduler(
      db,
      defaultPanelTransferDeps({
        sshExec: relaySshExec,
        databasePath: env.databasePath,
        masterKey: env.masterKey,
        copyFileToRemote: buildCopyFileToRemoteViaSsh(relaySshExec),
      }),
    );
    startPanelFenceScheduler(db, relaySshExec, env.masterKey);
  }
  return serverState;
}

export default {
  get port() {
    return getServerState().env.port;
  },
  fetch(req: Request, server: unknown) {
    const { app } = getServerState();
    return app.fetch(req, { server } as { server: unknown });
  },
  websocket,
};