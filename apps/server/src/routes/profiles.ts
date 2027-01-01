import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { getCookie } from "hono/cookie";
import type { UpgradeWebSocket } from "hono/ws";
import { SESSION_COOKIE } from "../auth/cookie";
import { getSessionUserId } from "../auth/session";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import {
  decryptSshCredential,
  prepareProfileSshStorage,
  SshCredentialError,
  type SshAuthMethod,
} from "../vpn/sshCredential";
import {
  buildClearServerPlan,
  buildClearServerScript,
  runHostTeardown,
} from "../relay/relayTeardown";
import { getAppSettings } from "../db/appSettings";
import { afterSubscriptionCacheMutation } from "../subscriptions/subscriptionCacheInvalidate";
import type { Env } from "../env";
import { vpnProfileCreate, vpnProfileUpdate } from "../types";
import { createProfileSshWebSocketHandlers } from "../vpn/profileSshBridge";
import { resolveProfileSshTerminal } from "../vpn/profileSshTerminalGate";
import {
  checkProfileServerStatus,
  type ServerReachabilityStatus,
  type SshReachabilityCheckFn,
} from "../vpn/serverReachabilityProbe";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import { enqueueAutoStandbyProvision } from "../panel/autoStandbyQueue";
import { scheduleHostNethealInstallForNewProfile } from "../vpn/hostNethealApply";
import { defaultPanelTransferDeps } from "../panel/panelTransfer";
import { buildCopyFileToRemoteViaSsh } from "../panel/panelTransferCopy";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { buildSshExecUsingSpawn, type SshExecFn } from "../vpn/sshExec";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import {
  getProfileMgmtTunnel,
  listAllProfileMgmtTunnels,
  toProfileMgmtTunnelSummary,
  type ProfileMgmtTunnelSummary,
} from "../vpn/mgmtTunnelDb";
import type { LocalExecFn } from "../vpn/mgmtTunnelPortalApply";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { profileMgmtTunnelRoutes } from "./mgmtTunnel";
import { lookupCountryCodeForHost } from "../vpn/geoipCountry";
import {
  detectAndPersistProfileCountry,
  initialNetworkEnvironmentOnCreate,
} from "../vpn/profileNetworkEnvironment";
import type { NetworkEnvironment } from "../vpn/networkEnvironment";

type VpnProfileRow = {
  id: number;
  label: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  server_status: string;
  server_latency_ms: number | null;
  server_status_error: string | null;
  server_status_checked_at: string | null;
  network_environment: string;
  country_code: string | null;
  network_environment_user_set: number;
  ssh_auth_method: string;
  created_at: string;
  updated_at: string;
};

type VpnProfileSecretRow = VpnProfileRow & {
  ssh_password_ciphertext: Uint8Array;
  ssh_password_nonce: Uint8Array;
};

type ProfilesEnv = Pick<Env, "masterKey" | "databasePath">;

export type ProfilesRoutesOptions = {
  sshExec?: SshExecFn;
  upgradeWebSocket?: UpgradeWebSocket;
  serverStatusChecker?: SshReachabilityCheckFn;
  serverStatusCheckTimeoutMs?: number;
  mgmtTunnelLocalExec?: LocalExecFn;
  databasePath?: string;
};

function toProfileDto(row: VpnProfileRow, mgmtTunnel: ProfileMgmtTunnelSummary | null = null) {
  return {
    id: row.id,
    label: row.label,
    host: row.host,
    sshPort: row.ssh_port,
    sshUser: row.ssh_user,
    serverStatus: row.server_status as ServerReachabilityStatus,
    serverLatencyMs: row.server_latency_ms == null ? null : Number(row.server_latency_ms),
    serverStatusError: row.server_status_error ?? null,
    serverStatusCheckedAt: row.server_status_checked_at ?? null,
    networkEnvironment: row.network_environment as NetworkEnvironment,
    countryCode: row.country_code ?? null,
    networkEnvironmentUserSet: Boolean(row.network_environment_user_set),
    sshAuthMethod: row.ssh_auth_method as SshAuthMethod,
    mgmtTunnel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function listAllProfileDtos(db: Database) {
  const rows = listAllProfiles(db);
  const tunnels = listAllProfileMgmtTunnels(db);
  const byProfile = new Map(tunnels.map((t) => [t.profile_id, toProfileMgmtTunnelSummary(t)]));
  return rows.map((row) => toProfileDto(row, byProfile.get(row.id) ?? null));
}

function toProfileDtoWithTunnel(db: Database, row: VpnProfileRow) {
  return toProfileDto(row, toProfileMgmtTunnelSummary(getProfileMgmtTunnel(db, row.id)));
}

async function readJson(c: Context) {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function parseId(idParam: string): number | null {
  const id = Number(idParam);
  if (!Number.isInteger(id) || id < 1) {
    return null;
  }

  return id;
}

function getProfileById(db: Database, id: number): VpnProfileSecretRow | null {
  return (
    db
      .query<VpnProfileSecretRow, [number]>(
        `SELECT
          id,
          label,
          host,
          ssh_port,
          ssh_user,
          server_status,
          server_latency_ms,
          server_status_error,
          server_status_checked_at,
          network_environment,
          country_code,
          network_environment_user_set,
          ssh_auth_method,
          ssh_password_ciphertext,
          ssh_password_nonce,
          created_at,
          updated_at
        FROM vpn_profiles
        WHERE id = ?`,
      )
      .get(id) ?? null
  );
}

function listAllProfiles(db: Database): VpnProfileRow[] {
  return db
    .query<VpnProfileRow, []>(
      `SELECT
        id,
        label,
        host,
        ssh_port,
        ssh_user,
        server_status,
        server_latency_ms,
        server_status_error,
        server_status_checked_at,
        network_environment,
        country_code,
        network_environment_user_set,
        ssh_auth_method,
        created_at,
        updated_at
      FROM vpn_profiles
      ORDER BY id ASC`,
    )
    .all();
}

/** SSH exec for mgmt-tunnel fence checks when VPN SSH is enabled at request wiring time. */
export function resolveMgmtTunnelSshExec(
  db: Database,
  options: ProfilesRoutesOptions,
): SshExecFn | undefined {
  if (!getAppSettings(db).vpnSshEnabled) return undefined;
  return options.sshExec ?? buildSshExecUsingSpawn();
}

export function profilesRoutes(db: Database, env: ProfilesEnv, options: ProfilesRoutesOptions = {}) {
  const app = new Hono();
  const uw = options.upgradeWebSocket ?? upgradeWebSocket;

  app.get("/", (c) => {
    return c.json(listAllProfileDtos(db));
  });

  /** Browser SSH cannot read JSON from failed WS upgrades; check this before opening the socket. */
  app.get("/ssh-terminal/preflight", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const userId = getSessionUserId(db, token);
    if (userId === null) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return c.json({ sshTerminalEnabled: getAppSettings(db).vpnSshEnabled });
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    const parsed = vpnProfileCreate.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid VPN profile payload", details: parsed.error.flatten() }, 400);
    }

    const {
      label,
      host,
      sshPort,
      sshUser,
      sshPassword,
      sshPrivateKey,
      sshKeyPassphrase,
      networkEnvironment,
    } = parsed.data;
    const hostTrimmed = host.trim();

    let storedPlain: { plaintext: string; sshAuthMethod: SshAuthMethod };
    try {
      storedPlain = await prepareProfileSshStorage(
        sshPrivateKey
          ? { auth: "key", privateKey: sshPrivateKey, passphrase: sshKeyPassphrase }
          : { auth: "password", password: sshPassword! },
      );
    } catch (e) {
      if (e instanceof SshCredentialError) {
        const field = sshPrivateKey ? "sshPrivateKey" : "sshPassword";
        return c.json(
          { error: "Invalid VPN profile payload", details: { fieldErrors: { [field]: [e.message] } } },
          400,
        );
      }
      throw e;
    }

    const { ciphertext, nonce } = await encryptVpnPassword(env.masterKey, storedPlain.plaintext);
    const countryCode = await lookupCountryCodeForHost(hostTrimmed);
    const { env: netEnv, userSet } = initialNetworkEnvironmentOnCreate(networkEnvironment, countryCode);

    const result = db
      .query(
        `INSERT INTO vpn_profiles (
          label,
          host,
          ssh_port,
          ssh_user,
          ssh_password_ciphertext,
          ssh_password_nonce,
          ssh_auth_method,
          panel_hostname,
          server_status,
          server_latency_ms,
          server_status_error,
          server_status_checked_at,
          network_environment,
          country_code,
          network_environment_user_set
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        label.trim(),
        hostTrimmed,
        sshPort,
        sshUser.trim(),
        ciphertext,
        nonce,
        storedPlain.sshAuthMethod,
        hostTrimmed,
        netEnv,
        countryCode,
        userSet,
      );

    const newId = Number(result.lastInsertRowid);
    const sshExec = resolveMgmtTunnelSshExec(db, options);
    const databasePath = options.databasePath ?? env.databasePath;
    if (sshExec && isPrimaryPanel(db)) {
      scheduleHostNethealInstallForNewProfile({
        db,
        masterKey: env.masterKey,
        profileId: newId,
        sshExec,
      });
    }
    if (
      sshExec &&
      databasePath &&
      isPrimaryPanel(db) &&
      getAppSettings(db).autoStandbyOnNewServer
    ) {
      const deps = defaultPanelTransferDeps({
        sshExec,
        databasePath,
        masterKey: env.masterKey,
        copyFileToRemote: buildCopyFileToRemoteViaSsh(sshExec),
      });
      enqueueAutoStandbyProvision(db, deps, newId);
    }
    const created = getProfileById(db, newId);
    return c.json(toProfileDto(created!), 201);
  });

  app.post("/check-all", async (c) => {
    const rows = listAllProfiles(db);
    const concurrency = 5;
    const results: Array<{
      profileId: number;
      reachable: boolean;
      latencyMs?: number;
      checkedAt: string;
      error?: string;
    }> = [];

    for (let i = 0; i < rows.length; i += concurrency) {
      const batch = rows.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (row) => {
          const check = await checkProfileServerStatus({
            db,
            masterKey: env.masterKey,
            profileId: row.id,
            checker: options.serverStatusChecker,
            timeoutMs: options.serverStatusCheckTimeoutMs,
          });
          return {
            profileId: row.id,
            reachable: check?.reachable ?? false,
            ...(check?.latencyMs !== undefined ? { latencyMs: check.latencyMs } : {}),
            checkedAt: check?.checkedAt ?? new Date().toISOString(),
            ...(check?.error !== undefined ? { error: check.error } : {}),
          };
        }),
      );
      results.push(...batchResults);
    }

    return c.json({
      results,
      profiles: listAllProfileDtos(db),
    });
  });

  app.post("/:id/check", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }

    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const result = await checkProfileServerStatus({
      db,
      masterKey: env.masterKey,
      profileId: id,
      checker: options.serverStatusChecker,
      timeoutMs: options.serverStatusCheckTimeoutMs,
    });

    if (!result) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const updated = getProfileById(db, id);
    return c.json({
      ...result,
      profile: toProfileDtoWithTunnel(db, updated!),
    });
  });

  app.get("/:id/clear-plan", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }

    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const plan = buildClearServerPlan({
      id: existing.id,
      label: existing.label,
      host: existing.host,
      sshPort: existing.ssh_port,
    });
    return c.json({ ok: true, dryRun: true, plan });
  });

  app.post("/:id/clear", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }

    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const rawQueryDryRun = c.req.query("dryRun");
    const body = await readJson(c);
    const bodyDryRun =
      body && typeof body === "object" && "dryRun" in body
        ? Boolean((body as { dryRun?: unknown }).dryRun)
        : false;
    const dryRun = rawQueryDryRun === "1" || rawQueryDryRun === "true" || bodyDryRun;

    const plan = buildClearServerPlan({
      id: existing.id,
      label: existing.label,
      host: existing.host,
      sshPort: existing.ssh_port,
    });

    if (dryRun) {
      return c.json({ ok: true, dryRun: true, plan });
    }

    const relayPairIds = db
      .query<{ id: number }, [number, number]>(
        `SELECT id FROM relay_pairs
         WHERE entry_profile_id = ? OR exit_profile_id = ?
         ORDER BY id ASC`,
      )
      .all(id, id)
      .map((r) => r.id);

    const credential = await decryptSshCredential(
      env.masterKey,
      existing.ssh_password_ciphertext,
      existing.ssh_password_nonce,
    );
    const script = buildClearServerScript({ sshPort: existing.ssh_port });
    const knownHostsFile = getAppSettings(db).sshKnownHostsFile ?? undefined;
    const sshExec = options.sshExec ?? buildSshExecUsingSpawn();

    const clearEndpoint = await resolveProfileSshEndpoint(db, existing.id, {
      host: existing.host,
      port: existing.ssh_port,
    });

    const runClear = async () => {
    try {
      await assertCanMutateProfile(db, env.masterKey, sshExec, existing.id);
      const result = await runHostTeardown({
        profile: {
          id: existing.id,
          label: existing.label,
          host: clearEndpoint.host,
          sshPort: clearEndpoint.port,
          sshUser: existing.ssh_user,
        },
        credential,
        script,
        sshExec,
        knownHostsFile,
      });

      return c.json(
        {
          ok: result.ok,
          dryRun: false,
          plan,
          result,
        },
        result.ok ? 200 : 502,
      );
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      throw e;
    }
    };

    const lockRelayPairs = async (index: number): Promise<Response> => {
      if (index >= relayPairIds.length) return runClear();
      return withRelayPairMutationLock(relayPairIds[index]!, () => lockRelayPairs(index + 1));
    };
  return lockRelayPairs(0);
  });

  app.patch("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }

    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const rawBody = await readJson(c);
    const body =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? { ...rawBody } : rawBody;

    if (body && typeof body === "object") {
      if (body.sshPassword === "") delete body.sshPassword;
      if (body.sshPrivateKey === "") delete body.sshPrivateKey;
      if (body.sshKeyPassphrase === "") delete body.sshKeyPassphrase;
    }

    const parsed = vpnProfileUpdate.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid VPN profile payload", details: parsed.error.flatten() }, 400);
    }

    const {
      label,
      host,
      sshPort,
      sshUser,
      sshPassword,
      sshPrivateKey,
      sshKeyPassphrase,
      networkEnvironment,
    } = parsed.data;
    const mergedLabel = (label ?? existing.label).trim();
    const mergedHost = (host ?? existing.host).trim();
    const mergedPort = sshPort ?? existing.ssh_port;
    const mergedUser = (sshUser ?? existing.ssh_user).trim();

    let ciphertext = existing.ssh_password_ciphertext;
    let nonce = existing.ssh_password_nonce;
    let sshAuthMethod = existing.ssh_auth_method as SshAuthMethod;
    const credentialUpdate = sshPassword !== undefined || sshPrivateKey !== undefined;
    if (credentialUpdate) {
      let storedPlain: { plaintext: string; sshAuthMethod: SshAuthMethod };
      try {
        storedPlain = await prepareProfileSshStorage(
          sshPrivateKey !== undefined
            ? { auth: "key", privateKey: sshPrivateKey, passphrase: sshKeyPassphrase }
            : { auth: "password", password: sshPassword! },
        );
      } catch (e) {
        if (e instanceof SshCredentialError) {
          const field = sshPrivateKey !== undefined ? "sshPrivateKey" : "sshPassword";
          return c.json(
            {
              error: "Invalid VPN profile payload",
              details: { fieldErrors: { [field]: [e.message] } },
            },
            400,
          );
        }
        throw e;
      }
      const encrypted = await encryptVpnPassword(env.masterKey, storedPlain.plaintext);
      ciphertext = encrypted.ciphertext;
      nonce = encrypted.nonce;
      sshAuthMethod = storedPlain.sshAuthMethod;
    }

    const sshChanged =
      mergedHost !== existing.host ||
      mergedPort !== existing.ssh_port ||
      mergedUser !== existing.ssh_user ||
      credentialUpdate;

    const resetStatusClause = sshChanged
      ? `,
        server_status = 'unknown',
        server_latency_ms = NULL,
        server_status_error = NULL,
        server_status_checked_at = NULL`
      : "";

    const netEnvClause =
      networkEnvironment !== undefined
        ? `, network_environment = ?, network_environment_user_set = 1`
        : "";
    const netEnvParams = networkEnvironment !== undefined ? [networkEnvironment] : [];

    db.query(
      `UPDATE vpn_profiles
      SET
        label = ?,
        host = ?,
        ssh_port = ?,
        ssh_user = ?,
        ssh_password_ciphertext = ?,
        ssh_password_nonce = ?,
        ssh_auth_method = ?,
        updated_at = datetime('now')${resetStatusClause}${netEnvClause}
      WHERE id = ?`,
    ).run(
      mergedLabel,
      mergedHost,
      mergedPort,
      mergedUser,
      ciphertext,
      nonce,
      sshAuthMethod,
      ...netEnvParams,
      id,
    );

    if (host && host.trim() !== existing.host) {
      void detectAndPersistProfileCountry(db, id, mergedHost);
    }

    const updated = getProfileById(db, id);
    return c.json(toProfileDtoWithTunnel(db, updated!));
  });

  app.post("/:id/pin-censored", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }
    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }
    db.query(
      `UPDATE vpn_profiles
       SET network_environment = 'censored', network_environment_user_set = 1, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(id);
    const updated = getProfileById(db, id);
    return c.json(toProfileDtoWithTunnel(db, updated!));
  });

  function deleteVpnProfileWithHopCleanup(db: Database, id: number) {
    const affectedRows = db
      .query<{ chain_id: number }, [number]>(
        "SELECT DISTINCT chain_id FROM chain_hops WHERE vpn_profile_id = ?",
      )
      .all(id);
    const affectedChainIds = affectedRows.map((r) => r.chain_id);

    db.query("DELETE FROM chain_hops WHERE vpn_profile_id = ?").run(id);

    for (const chainId of affectedChainIds) {
      const remaining = db
        .query<{ id: number }, [number]>(
          "SELECT id FROM chain_hops WHERE chain_id = ? ORDER BY position ASC, id ASC",
        )
        .all(chainId);

      if (remaining.length === 0) {
        db.query("DELETE FROM chains WHERE id = ?").run(chainId);
        continue;
      }

      for (let i = 0; i < remaining.length; i++) {
        db.query("UPDATE chain_hops SET position = ? WHERE id = ?").run(i, remaining[i].id);
      }
    }

    db.query("DELETE FROM vpn_profiles WHERE id = ?").run(id);
  }

  app.delete("/:id", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return c.json({ error: "Invalid profile id" }, 400);
    }

    const existing = getProfileById(db, id);
    if (!existing) {
      return c.json({ error: "Profile not found" }, 404);
    }

    const rawForce = c.req.query("force");
    if (rawForce !== undefined && rawForce !== "true" && rawForce !== "1") {
      return c.json({ error: "Invalid force parameter" }, 400);
    }

    if (rawForce === "true" || rawForce === "1") {
      db.exec("BEGIN");
      try {
        deleteVpnProfileWithHopCleanup(db, id);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      void afterSubscriptionCacheMutation(db, env.masterKey, { clearActiveRelease: true });
      return c.json({ ok: true });
    }

    try {
      db.query("DELETE FROM vpn_profiles WHERE id = ?").run(id);
      void afterSubscriptionCacheMutation(db, env.masterKey, { clearActiveRelease: true });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof Error && error.message.includes("FOREIGN KEY constraint failed")) {
        return c.json({ error: "Profile is in use by one or more chain hops" }, 409);
      }

      throw error;
    }
  });

  app.get(
    "/:id/ssh",
    async (c, next) => {
      const upgrade = c.req.header("Upgrade");
      if (!upgrade || upgrade.toLowerCase() !== "websocket") {
        return c.json({ error: "Expected WebSocket upgrade" }, 426);
      }

      const id = parseId(c.req.param("id"));
      if (id === null) {
        return c.json({ error: "Invalid VPN profile id" }, 400);
      }

      const token = getCookie(c, SESSION_COOKIE);
      const userId = getSessionUserId(db, token);
      const appSettings = getAppSettings(db);

      const gate = await resolveProfileSshTerminal({
        db,
        masterKey: env.masterKey,
        vpnSshEnabled: appSettings.vpnSshEnabled,
        userId,
        profileId: id,
      });

      if (!gate.ok) {
        const message =
          gate.status === 401
            ? "Unauthorized"
            : gate.status === 403
              ? "SSH is disabled on this server"
              : gate.status === 400
                ? "Invalid VPN profile id"
                : "Profile not found";
        return c.json({ error: message }, gate.status);
      }

      c.set("sshTerminalGate", gate);
      await next();
    },
    uw((c) => {
      const gate = c.get("sshTerminalGate");
      const appSettings = getAppSettings(db);
      return createProfileSshWebSocketHandlers({
        row: gate.row,
        sshCredential: gate.sshCredential,
        env: { sshKnownHostsFile: appSettings.sshKnownHostsFile ?? undefined },
      });
    }),
  );

  app.route(
    "/",
    profileMgmtTunnelRoutes(db, {
      masterKey: env.masterKey,
      localExec: options.mgmtTunnelLocalExec,
      resolveSshExec: () => resolveMgmtTunnelSshExec(db, options),
    }),
  );

  return app;
}
