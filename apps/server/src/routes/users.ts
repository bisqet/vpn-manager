import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { resolveEffectiveSubscriptionBaseUrl } from "../db/appSettings";
import { backfillVpnUsersFromRelaySubscribers } from "../db/migrateVpnUsers";
import {
  getVpnUserWithTokenById,
  insertVpnUserWithToken,
  updateVpnUserSubscriptionToken,
  type VpnUserWithTokenRow,
} from "../db/vpnUserTokens";
import { activeCdnFallback } from "../relay/cdnFallback/schema";
import { syncAllRelayTrafficStats } from "../relay/relayTrafficCollector";
import { relayPairConfigSchema } from "../relay/types";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import {
  grantUserChainAccess,
  revokeUserChainAccess,
  rotateUserTokensOnChains,
  updateUserEnabledOnChains,
  type ChainSyncResult,
} from "../users/userProvisioning";
import type { SshExecFn } from "../vpn/sshExec";
import {
  reconcileUserLimits,
  userLimitBlockReason,
} from "../users/userLimitEnforcement";
import {
  afterSubscriptionCacheMutation,
  syncSubscriptionCacheMutation,
} from "../subscriptions/subscriptionCacheInvalidate";
import { subscriptionCacheWritesEnabled } from "../subscriptions/subscriptionCache";

export type UsersRoutesOptions = {
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
  webBasePathSlug?: string;
};

type VpnUserRow = VpnUserWithTokenRow;

export type VpnUserStatus = "online" | "active" | "disabled" | "over_limit" | "expired";

const BYTES_PER_GB = 1024 * 1024 * 1024;

function computeUserStatus(row: VpnUserRow, nowSec = Math.floor(Date.now() / 1000)): VpnUserStatus {
  if (row.enabled !== 1) return "disabled";
  const limitReason = userLimitBlockReason(row, nowSec);
  if (limitReason === "expired") return "expired";
  if (limitReason === "over_limit") return "over_limit";
  if ((row.online_connections ?? 0) > 0) return "online";
  return "active";
}

function parseTrafficLimitBytes(body: Record<string, unknown>): { provided: boolean; value?: number; error?: string } {
  if ("trafficLimitBytes" in body && body.trafficLimitBytes !== undefined) {
    if (body.trafficLimitBytes === null) return { provided: true, value: 0 };
    if (typeof body.trafficLimitBytes !== "number" || !Number.isFinite(body.trafficLimitBytes) || body.trafficLimitBytes < 0) {
      return { provided: true, error: "trafficLimitBytes must be a non-negative number" };
    }
    return { provided: true, value: Math.floor(body.trafficLimitBytes) };
  }
  if ("trafficLimitGb" in body && body.trafficLimitGb !== undefined) {
    if (body.trafficLimitGb === null) return { provided: true, value: 0 };
    if (typeof body.trafficLimitGb !== "number" || !Number.isFinite(body.trafficLimitGb) || body.trafficLimitGb < 0) {
      return { provided: true, error: "trafficLimitGb must be a non-negative number" };
    }
    return { provided: true, value: Math.round(body.trafficLimitGb * BYTES_PER_GB) };
  }
  return { provided: false };
}

function parseExpireAt(body: Record<string, unknown>): { provided: boolean; value?: number; error?: string } {
  if (!("expireAt" in body) || body.expireAt === undefined) {
    return { provided: false };
  }
  if (body.expireAt === null || body.expireAt === 0 || body.expireAt === "") {
    return { provided: true, value: 0 };
  }
  if (typeof body.expireAt === "number") {
    if (!Number.isFinite(body.expireAt) || body.expireAt < 0) {
      return { provided: true, error: "expireAt must be a non-negative Unix timestamp in seconds" };
    }
    return { provided: true, value: Math.floor(body.expireAt) };
  }
  if (typeof body.expireAt === "string") {
    const ms = Date.parse(body.expireAt);
    if (!Number.isFinite(ms) || ms < 0) {
      return { provided: true, error: "expireAt must be a valid ISO date or Unix timestamp" };
    }
    return { provided: true, value: Math.floor(ms / 1000) };
  }
  return { provided: true, error: "expireAt must be a Unix timestamp, ISO date string, or null" };
}

type UserChainDetailRow = {
  chain_id: number;
  chain_name: string;
  relay_subscriber_id: number | null;
  pair_id: number | null;
  pair_apply_status: string | null;
  pair_config_json: string | null;
};

export type VpnUserChainSummary = {
  id: number;
  name: string;
  relayPairId: number | null;
  relaySubscriberId: number | null;
  applyStatus: string | null;
  protocols: string[];
};

export type VpnUserDto = {
  id: string;
  name: string;
  enabled: boolean;
  limitBlocked: boolean;
  status: VpnUserStatus;
  uploadBytes: number;
  downloadBytes: number;
  totalBytes: number;
  trafficLimitBytes: number;
  trafficLimitGb: number;
  expireAt: number;
  lastSeenAt: string | null;
  onlineConnections: number;
  statsUpdatedAt: string | null;
  subscriptionPath: string;
  subscriptionUrl: string;
  subscriptionBaseConfigured: boolean;
  chainIds: number[];
  chains: VpnUserChainSummary[];
  createdAt: string;
  updatedAt: string;
};

function buildSubscriptionLinks(
  c: Context,
  token: string,
  webBasePathSlug: string,
  effectiveSubscriptionBaseUrl: string,
): { subscriptionPath: string; subscriptionUrl: string; subscriptionBaseConfigured: boolean } {
  if (effectiveSubscriptionBaseUrl !== "") {
    const subscriptionPath = `/sub/${encodeURIComponent(token)}`;
    const subscriptionUrl = `${effectiveSubscriptionBaseUrl}${subscriptionPath}`;
    return { subscriptionPath, subscriptionUrl, subscriptionBaseConfigured: true };
  }
  const prefix = webBasePathSlug ? `/${webBasePathSlug}` : "";
  const subscriptionPath = `${prefix}/sub/${encodeURIComponent(token)}`;
  const url = new URL(c.req.url);
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || c.req.header("host") || url.host;
  const proto = forwardedProto || url.protocol.replace(/:$/, "");
  const subscriptionUrl = `${proto}://${host}${subscriptionPath}`;
  return { subscriptionPath, subscriptionUrl, subscriptionBaseConfigured: false };
}

function protocolsFromPairConfig(configJson: string | null): string[] {
  if (!configJson) return [];
  try {
    const parsed = relayPairConfigSchema.parse(JSON.parse(configJson));
    const list = ["Hysteria2", "TUIC", "VLESS Vision"];
    if (activeCdnFallback(parsed)) {
      list.push("CDN Bypass");
    }
    return list;
  } catch {
    return ["Hysteria2", "TUIC", "VLESS Vision"];
  }
}

function loadUserDto(
  db: Database,
  c: Context,
  userId: string,
  webBasePathSlug: string,
): VpnUserDto | null {
  const row = getVpnUserWithTokenById(db, userId);
  if (!row) return null;

  const chainRows = db
    .query<UserChainDetailRow, [string]>(
      `SELECT
         vuc.chain_id,
         c.name AS chain_name,
         vuc.relay_subscriber_id,
         rp.id AS pair_id,
         rp.apply_status AS pair_apply_status,
         rp.config_json AS pair_config_json
       FROM vpn_user_chains vuc
       JOIN chains c ON c.id = vuc.chain_id
       LEFT JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
       LEFT JOIN relay_pairs rp ON rp.id = rs.relay_pair_id
       WHERE vuc.user_id = ?
       ORDER BY vuc.chain_id ASC`,
    )
    .all(row.id);

  const chains: VpnUserChainSummary[] = chainRows.map((cr) => ({
    id: cr.chain_id,
    name: cr.chain_name,
    relayPairId: cr.pair_id,
    relaySubscriberId: cr.relay_subscriber_id,
    applyStatus: cr.pair_apply_status,
    protocols: protocolsFromPairConfig(cr.pair_config_json),
  }));

  const { effectiveSubscriptionBaseUrl } = resolveEffectiveSubscriptionBaseUrl(db);
  const { subscriptionPath, subscriptionUrl, subscriptionBaseConfigured } = buildSubscriptionLinks(
    c,
    row.subscription_token,
    webBasePathSlug,
    effectiveSubscriptionBaseUrl,
  );

  const uploadBytes = row.upload_bytes ?? 0;
  const downloadBytes = row.download_bytes ?? 0;
  const trafficLimitBytes = row.traffic_limit_bytes ?? 0;
  const expireAt = row.expire_at ?? 0;
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    limitBlocked: (row.limit_blocked ?? 0) === 1,
    status: computeUserStatus(row),
    uploadBytes,
    downloadBytes,
    totalBytes: uploadBytes + downloadBytes,
    trafficLimitBytes,
    trafficLimitGb: trafficLimitBytes > 0 ? Number((trafficLimitBytes / BYTES_PER_GB).toFixed(2)) : 0,
    expireAt,
    lastSeenAt: row.last_seen_at ?? null,
    onlineConnections: row.online_connections ?? 0,
    statsUpdatedAt: row.stats_updated_at ?? null,
    subscriptionPath,
    subscriptionUrl,
    subscriptionBaseConfigured,
    chainIds: chains.map((ch) => ch.id),
    chains,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseChainIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!Number.isInteger(item) || (item as number) < 1) return null;
    const id = item as number;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function missingChainIds(db: Database, chainIds: number[]): number[] {
  const missing: number[] = [];
  for (const id of chainIds) {
    const exists = db.query<{ id: number }, [number]>("SELECT id FROM chains WHERE id = ?").get(id);
    if (!exists) missing.push(id);
  }
  return missing;
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function usersRoutes(db: Database, opts: UsersRoutesOptions) {
  const app = new Hono();
  const slug = opts.webBasePathSlug ?? "";

  app.get("/", (c) => {
    backfillVpnUsersFromRelaySubscribers(db);
    const rows = db
      .query<{ id: string }, []>("SELECT id FROM vpn_users ORDER BY created_at ASC, name ASC")
      .all();
    const users = rows
      .map((r) => loadUserDto(db, c, r.id, slug))
      .filter((u): u is VpnUserDto => u !== null);
    return c.json({ users });
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "Invalid user payload" }, 400);

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return c.json({ error: "User name is required" }, 400);

    let chainIds: number[] = [];
    if ("chainIds" in body && body.chainIds !== undefined) {
      const parsed = parseChainIds(body.chainIds);
      if (parsed === null) return c.json({ error: "chainIds must be an array of chain IDs" }, 400);
      const missing = missingChainIds(db, parsed);
      if (missing.length > 0) {
        return c.json({ error: `Unknown chain ID(s): ${missing.join(", ")}` }, 400);
      }
      chainIds = parsed;
    }

    const enabled = typeof body.enabled === "boolean" ? body.enabled : true;
    const limitParsed = parseTrafficLimitBytes(body);
    if (limitParsed.error) return c.json({ error: limitParsed.error }, 400);
    const expireParsed = parseExpireAt(body);
    if (expireParsed.error) return c.json({ error: expireParsed.error }, 400);
    const trafficLimitBytes = limitParsed.value ?? 0;
    const expireAt = expireParsed.value ?? 0;

    const id = crypto.randomUUID();
    const subscriptionToken = crypto.randomUUID();

    insertVpnUserWithToken(db, {
      id,
      name,
      subscriptionToken,
      enabled,
      trafficLimitBytes,
      expireAt,
    });

    const syncResults: ChainSyncResult[] = [];
    for (const chainId of chainIds) {
      syncResults.push(
        await grantUserChainAccess({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          userName: name,
          userSubscriptionToken: subscriptionToken,
          userEnabled: enabled,
          chainId,
        }),
      );
    }

    if (trafficLimitBytes > 0 || expireAt > 0) {
      db.query(
        `UPDATE relay_subscribers
         SET traffic_total = ?, traffic_expire = ?, updated_at = datetime('now')
         WHERE id IN (
           SELECT relay_subscriber_id FROM vpn_user_chains
           WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
         )`,
      ).run(trafficLimitBytes, expireAt, id);
    }

    const user = loadUserDto(db, c, id, slug)!;
    void afterSubscriptionCacheMutation(db, opts.masterKey);
    return c.json({ user, syncResults }, 201);
  });

  app.post("/stats/sync", async (c) => {
    backfillVpnUsersFromRelaySubscribers(db);
    if (!opts.sshExec) {
      const rows = db
        .query<{ id: string }, []>("SELECT id FROM vpn_users ORDER BY created_at ASC, name ASC")
        .all();
      const users = rows
        .map((r) => loadUserDto(db, c, r.id, slug))
        .filter((u): u is VpnUserDto => u !== null);
      return c.json({
        ok: true,
        syncedPairs: 0,
        skipped: true,
        reason: "SSH is disabled",
        errors: [],
        users,
      });
    }

    const syncRes = await syncAllRelayTrafficStats({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
    });
    await reconcileUserLimits({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
    });
    const rows = db
      .query<{ id: string }, []>("SELECT id FROM vpn_users ORDER BY created_at ASC, name ASC")
      .all();
    const users = rows
      .map((r) => loadUserDto(db, c, r.id, slug))
      .filter((u): u is VpnUserDto => u !== null);
    return c.json({
      ok: true,
      syncedPairs: syncRes.syncedPairs,
      errors: syncRes.errors,
      users,
    });
  });

  app.patch("/:id", async (c) => {
    const id = c.req.param("id");
    const existing = getVpnUserWithTokenById(db, id);
    if (!existing) return c.json({ error: "User not found" }, 404);

    const body = await readJson(c);
    if (!body) return c.json({ error: "Invalid user payload" }, 400);

    let nextName = existing.name;
    let nextEnabled = existing.enabled === 1;
    const syncResults: ChainSyncResult[] = [];
    let syncScheduled = false;
    const deferRelayApply = true;

    if ("name" in body && body.name !== undefined) {
      const trimmed = typeof body.name === "string" ? body.name.trim() : "";
      if (!trimmed) return c.json({ error: "User name cannot be empty" }, 400);
      nextName = trimmed;
      if (nextName !== existing.name) {
        db.query("UPDATE vpn_users SET name = ?, updated_at = datetime('now') WHERE id = ?").run(
          nextName,
          id,
        );
        db.query(
          `UPDATE relay_subscribers
           SET display_name = ?, updated_at = datetime('now')
           WHERE id IN (
             SELECT relay_subscriber_id FROM vpn_user_chains
             WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
           )`,
        ).run(nextName, id);
      }
    }

    if ("enabled" in body && body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return c.json({ error: "enabled must be a boolean" }, 400);
      }
      nextEnabled = body.enabled;
      if (nextEnabled !== (existing.enabled === 1)) {
        db.query("UPDATE vpn_users SET enabled = ?, updated_at = datetime('now') WHERE id = ?").run(
          nextEnabled ? 1 : 0,
          id,
        );
        if (!nextEnabled) {
          syncSubscriptionCacheMutation({ revokeTokens: [existing.subscription_token] });
        }
        const enabledSync = await updateUserEnabledOnChains({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          enabled: nextEnabled,
          deferRelayApply,
        });
        syncResults.push(...enabledSync);
        syncScheduled =
          syncScheduled || enabledSync.some((r) => r.detail === "Relay apply scheduled in background.");
      }
    }

    if ("chainIds" in body && body.chainIds !== undefined) {
      const desired = parseChainIds(body.chainIds);
      if (desired === null) return c.json({ error: "chainIds must be an array of chain IDs" }, 400);
      const missing = missingChainIds(db, desired);
      if (missing.length > 0) {
        return c.json({ error: `Unknown chain ID(s): ${missing.join(", ")}` }, 400);
      }

      const currentRows = db
        .query<{ chain_id: number }, [string]>(
          "SELECT chain_id FROM vpn_user_chains WHERE user_id = ?",
        )
        .all(id);
      const currentSet = new Set(currentRows.map((r) => r.chain_id));
      const desiredSet = new Set(desired);

      const toAdd = desired.filter((cid) => !currentSet.has(cid));
      const toRemove = [...currentSet].filter((cid) => !desiredSet.has(cid));

      for (const chainId of toAdd) {
        const result = await grantUserChainAccess({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          userName: nextName,
          userSubscriptionToken: existing.subscription_token,
          userEnabled: nextEnabled,
          chainId,
          deferRelayApply,
        });
        syncResults.push(result);
        if (result.detail === "Relay apply scheduled in background.") syncScheduled = true;
      }

      for (const chainId of toRemove) {
        const result = await revokeUserChainAccess({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          chainId,
          deferRelayApply,
        });
        syncResults.push(result);
        if (result.detail === "Relay apply scheduled in background.") syncScheduled = true;
      }

      if (toAdd.length > 0 || toRemove.length > 0) {
        db.query("UPDATE vpn_users SET updated_at = datetime('now') WHERE id = ?").run(id);
      }
    }

    const limitParsed = parseTrafficLimitBytes(body);
    if (limitParsed.error) return c.json({ error: limitParsed.error }, 400);
    if (limitParsed.provided) {
      db.query(
        "UPDATE vpn_users SET traffic_limit_bytes = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(limitParsed.value!, id);
      db.query(
        `UPDATE relay_subscribers
         SET traffic_total = ?, updated_at = datetime('now')
         WHERE id IN (
           SELECT relay_subscriber_id FROM vpn_user_chains
           WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
         )`,
      ).run(limitParsed.value!, id);
    }

    const expireParsed = parseExpireAt(body);
    if (expireParsed.error) return c.json({ error: expireParsed.error }, 400);
    if (expireParsed.provided) {
      db.query(
        "UPDATE vpn_users SET expire_at = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(expireParsed.value!, id);
      db.query(
        `UPDATE relay_subscribers
         SET traffic_expire = ?, updated_at = datetime('now')
         WHERE id IN (
           SELECT relay_subscriber_id FROM vpn_user_chains
           WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
         )`,
      ).run(expireParsed.value!, id);
    }

    await reconcileUserLimits({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
      userId: id,
      deferRelayApply,
    });

    const user = loadUserDto(db, c, id, slug)!;
    void afterSubscriptionCacheMutation(db, opts.masterKey);
    return c.json({ user, syncResults, syncScheduled });
  });

  app.post("/:id/reset-traffic", async (c) => {
    const id = c.req.param("id");
    const existing = db
      .query<{ id: string }, [string]>("SELECT id FROM vpn_users WHERE id = ?")
      .get(id);
    if (!existing) return c.json({ error: "User not found" }, 404);

    const tx = db.transaction(() => {
      db.query(
        "UPDATE vpn_users SET upload_bytes = 0, download_bytes = 0, updated_at = datetime('now') WHERE id = ?",
      ).run(id);
      db.query(
        `UPDATE relay_subscribers
         SET traffic_upload = 0, traffic_download = 0, updated_at = datetime('now')
         WHERE id IN (
           SELECT relay_subscriber_id FROM vpn_user_chains
           WHERE user_id = ? AND relay_subscriber_id IS NOT NULL
         )`,
      ).run(id);
    });
    tx();

    await reconcileUserLimits({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
      userId: id,
      deferRelayApply: true,
    });

    const user = loadUserDto(db, c, id, slug)!;
    void afterSubscriptionCacheMutation(db, opts.masterKey);
    return c.json({ ok: true, user });
  });

  app.post("/:id/rotate-token", async (c) => {
    const id = c.req.param("id");
    const existing = getVpnUserWithTokenById(db, id);
    if (!existing) return c.json({ error: "User not found" }, 404);

    const oldToken = existing.subscription_token;
    const newToken = crypto.randomUUID();
    updateVpnUserSubscriptionToken(db, id, newToken);
    syncSubscriptionCacheMutation({ revokeTokens: [oldToken] });

    const syncResults = await rotateUserTokensOnChains({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
      userId: id,
      userName: existing.name,
      newSubscriptionToken: newToken,
    });

    const user = loadUserDto(db, c, id, slug)!;
    void afterSubscriptionCacheMutation(db, opts.masterKey);
    return c.json({ user, syncResults });
  });

  app.post("/:id/sync", async (c) => {
    const id = c.req.param("id");
    const existing = getVpnUserWithTokenById(db, id);
    if (!existing) return c.json({ error: "User not found" }, 404);

    const assigned = db
      .query<{ chain_id: number }, [string]>(
        "SELECT chain_id FROM vpn_user_chains WHERE user_id = ? ORDER BY chain_id ASC",
      )
      .all(id);

    const syncResults: ChainSyncResult[] = [];
    for (const row of assigned) {
      syncResults.push(
        await grantUserChainAccess({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          userName: existing.name,
          userSubscriptionToken: existing.subscription_token,
          userEnabled: existing.enabled === 1,
          chainId: row.chain_id,
        }),
      );
    }

    const user = loadUserDto(db, c, id, slug)!;
    return c.json({ ok: true, user, syncResults });
  });

  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    const row = db
      .query<{ id: string }, [string]>("SELECT id FROM vpn_users WHERE id = ?")
      .get(id);
    if (!row) return c.json({ error: "User not found" }, 404);

    let revokeToken: string | undefined;
    if (subscriptionCacheWritesEnabled()) {
      const existingUser = getVpnUserWithTokenById(db, id);
      revokeToken = existingUser?.subscription_token;
    }

    const assigned = db
      .query<{ chain_id: number }, [string]>(
        "SELECT chain_id FROM vpn_user_chains WHERE user_id = ? ORDER BY chain_id ASC",
      )
      .all(id);

    const syncResults: ChainSyncResult[] = [];
    for (const row of assigned) {
      syncResults.push(
        await revokeUserChainAccess({
          db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
          userId: id,
          chainId: row.chain_id,
        }),
      );
    }

    db.query("DELETE FROM vpn_users WHERE id = ?").run(id);
    void afterSubscriptionCacheMutation(db, opts.masterKey, revokeToken ? { revokeTokens: [revokeToken] } : undefined);
    return c.json({ ok: true, syncResults });
  });

  return app;
}

export function publicSubscriptionRoutes(db: Database, opts: { masterKey: Uint8Array }) {
  const app = new Hono();

  app.get("/:token", async (c) => {
    const token = c.req.param("token")?.trim();
    if (!token) return c.text("Not found", 404);

    const rendered = await renderUnifiedUserSubscription({
      db,
      masterKey: opts.masterKey,
      token,
      userAgent: c.req.header("user-agent"),
      formatParam: c.req.query("format"),
    });

    if (!rendered) {
      return c.text("Not found", 404);
    }

    return new Response(rendered.body, {
      status: 200,
      headers: {
        "Content-Type": rendered.contentType,
        ...rendered.headers,
      },
    });
  });

  return app;
}
