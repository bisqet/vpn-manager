import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { Hono } from "hono";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import { decryptSshCredential } from "../vpn/sshCredential";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../relay/renderRelayBundle";
import { ensureVisionRealityMaterial, generateRelayPairSecrets, randomToken } from "../relay/keys";
import { ensureRelaySecretsForRender } from "../relay/relayDesiredState";
import { buildRelaySubscriptionUrl } from "../relay/relaySubscriptionUrl";
import { loadChainRoutingForRelayPair } from "../relay/chainRoutingCompile";
import { buildRelaySubscriberArtifacts } from "../relay/relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "../relay/relaySubscriberRealityEnrich";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { buildUserSubscriptionBundle } from "../relay/subscriptionBuild";
import {
  relayPairConfigSchema,
  type RelayApplyStatus,
  type RelayHealthSnapshot,
  type RelayPairConfig,
} from "../relay/types";
import { ensureChainForRelayPair } from "../relay/chainLink";
import { provisionPendingRelaySubscribersForChain } from "../users/userProvisioning";
import { DEFAULT_RATHOLE_SERVICES, withDefaultRelayConfig } from "../relay/defaults";
import { redactRelayConfigForApi } from "../relay/relayDto";
import { cdnFallbackEndpointSchema } from "../relay/cdnFallback/schema";
import { buildCdnProviderInstructions, cdnProbeRemotePath } from "../relay/cdnFallback/instructions";
import { stripClientOnlyCdnPatch } from "../relay/cdnFallback/routePersist";
import { maskSecret } from "../relay/cdnFallback/secrets";
import {
  CdnDomainConflictError,
  CdnValidationError,
  persistRelayPairCdnUpdate,
  writeRelayPairConfigAndSecrets,
} from "../relay/cdnFallback/routePersist";
import { pickSubscriptionFormat, SUBSCRIPTION_FORMAT_FILES } from "../relay/subscriptionUa";
import { buildEntryRelayApplyPhases, buildExitRelayApplyPhases } from "../relay/applyPhases";
import { releasePortsForPair, rotatePublicPortsForPair } from "../relay/portAllocator";
import { resolvePairEffectiveBackboneMode } from "../relay/resolvePairBackboneMode";
import {
  buildEmbeddedCdnTeardownPlan,
  renderManagedCdnTeardownShellForExit,
} from "../relay/cdnFallback/cdnTeardown";
import { buildChainTeardownScript, pairTeardownScope } from "../relay/relayTeardown";
import { activeCdnFallback } from "../relay/cdnFallback/schema";
import { isIsolatedRelayPair } from "../relay/isolatedRelay";
import { usesXrayTieredBackbone } from "../relay/xrayTieredBackbone/transport";
import { relayBackupPathsForSide, renderedRelayRemotePaths } from "../relay/relayApplyPaths";
import { buildRelayRenderContext } from "../relay/relayRenderContext";
import { isTieredIsolatedPair } from "../relay/isolatedRelay";
import { applyRelayPair } from "../relay/relayApply";
import {
  applyRelayPairAfterSubscriberChange,
  subscriberApplyBlockedReason,
} from "../relay/relaySubscriberApply";
import { relayDryRunDiff, relayImportLive } from "./relayImport";
import { rollbackRelayPair } from "./relayOps";
import {
  getRelaySubscriberDetailRowById,
  getRelaySubscriberRowById,
  insertRelaySubscriber,
  listRelaySubscriberAdminRows,
  RELAY_SUBSCRIBER_AMNEZIA_FIELD,
  RELAY_SUBSCRIBER_CLASH_FIELD,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  RELAY_SUBSCRIBER_SINGBOX_FIELD,
  RELAY_SUBSCRIBER_XRAY_FIELD,
  updateRelaySubscriberAmneziawgConfig,
  updateRelaySubscriberToken,
} from "../db/relaySubscriberSecrets";
import { probeRelayPairHealth } from "../relay/relayHealth";
import { fetchRelayBackboneChainStatus } from "../relay/relayBackboneStatus";
import type { RelaySubscriberMutation } from "../relay/relaySubscriberDesired";
import { loginCookie } from "../xui/panelLoginCookie";
import { buildPanelHttpsUrl, resolvePanelHostname } from "../net/panelAddress";
import { encryptXuiSecretsJson } from "../crypto/xuiSecrets";
import type { SshExecFn } from "../vpn/sshExec";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { mapPanelFenceError } from "../panel/panelFenceHttp";
import {
  clearRelayPairStoppedState,
  RelayPairStopStartError,
  startRelayPair,
  stopRelayPair,
  removeRelayPairCdnMarkerIfPresent,
} from "../relay/relayPairStopStart";
import { isRelayPairStopped } from "../relay/relayPairStopGuards";
import { listChainsSharingRelayPair } from "../relay/relayPairStopShared";
import { relayPairStopIncomplete } from "../relay/relayPairStopTypes";
import { withRelayPairMutationLock } from "../relay/relayPairMutationLock";
import { afterSubscriptionCacheMutation } from "../subscriptions/subscriptionCacheInvalidate";
import { deletePairSniAllocations } from "../relay/sni443/hostSni443Db";
import { reconcileEntryHostSni443Front } from "../relay/sni443/sni443Reconcile";
import { legacyConversionRoutes } from "./relayLegacyConversion";
import { conversionBlocksStandardApply } from "../relay/legacyConversion/helpers";

type RelayRoutesOptions = {
  masterKey: Uint8Array;
  sshExec?: SshExecFn;
};

type RelayPairRow = {
  id: number;
  name: string;
  entry_profile_id: number;
  exit_profile_id: number;
  config_json: string;
  secrets_ciphertext: Uint8Array | null;
  secrets_nonce: Uint8Array | null;
  apply_status: string;
  backbone_active: string | null;
  health_json: string | null;
  last_apply_error: string | null;
  last_apply_at: string | null;
  stopped_at: string | null;
  stopped_units_json: string | null;
  created_at: string;
  updated_at: string;
};

function relayChainStoppedJson(c: Context) {
  return c.json({ error: "chain_stopped", code: "chain_stopped" }, 409);
}

function relayPairStopStartHttpStatus(code: string): number {
  if (code === "not_found") return 404;
  if (
    code === "legacy_shared_host" ||
    code === "applying" ||
    code === "tearing_down" ||
    code === "not_applied" ||
    code === "removed"
  ) {
    return 409;
  }
  return 500;
}

function exitProfilePanelReady(db: Database, exitProfileId: number): boolean {
  const row = db
    .query<
      {
        operational_status: string;
        xui_secrets_ciphertext: Uint8Array | null;
        xui_secrets_nonce: Uint8Array | null;
      },
      [number]
    >(
      `SELECT operational_status, xui_secrets_ciphertext, xui_secrets_nonce FROM vpn_profiles WHERE id = ?`,
    )
    .get(exitProfileId);
  return Boolean(
    row?.operational_status === "working" && row.xui_secrets_ciphertext && row.xui_secrets_nonce,
  );
}

async function deploySubscriberChange(
  opts: RelayRoutesOptions,
  db: Database,
  relayPairId: number,
  mutation?: RelaySubscriberMutation,
): Promise<{ blocked?: string; error?: string; noop?: boolean }> {
  const pair = db
    .query<
      { apply_status: string; config_json: string; exit_profile_id: number; stopped_at: string | null },
      [number]
    >("SELECT apply_status, config_json, exit_profile_id, stopped_at FROM relay_pairs WHERE id = ?")
    .get(relayPairId);
  const config = pair ? parseConfig(pair.config_json) : null;
  if (pair?.stopped_at) {
    return {};
  }
  if (!pair || pair.apply_status !== "applied") {
    if (pair && mutation && config?.adoption?.skipExitSubsPipeline) {
      return {
        blocked: `Relay pair is not applied (status "${pair.apply_status}"); run /apply noop cutover before subscriber changes.`,
      };
    }
    return {};
  }
  const blocked = subscriberApplyBlockedReason({
    config,
    sshExec: opts.sshExec,
    exitPanelOperational: exitProfilePanelReady(db, pair.exit_profile_id),
    dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
  });
  if (blocked) return { blocked };
  if (!opts.sshExec) return { blocked: "SSH is not configured." };
  try {
    const result = await applyRelayPairAfterSubscriberChange({
      db,
      masterKey: opts.masterKey,
      relayPairId,
      sshExec: opts.sshExec,
      mutation,
    });
    if (mutation && result.noop) {
      return {
        error:
          "subscriber change was not applied on relay hosts or exit panel (no file or panel changes detected)",
        noop: true,
      };
    }
    return {};
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function requireConfirm(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && (body as { confirm?: boolean }).confirm === true);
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
  if (!Number.isInteger(id) || id < 1) return null;
  return id;
}

function parseConfig(json: string): RelayPairConfig {
  return relayPairConfigSchema.parse(JSON.parse(json));
}

function healthFromRow(row: RelayPairRow): RelayHealthSnapshot {
  if (!row.health_json) {
    return {
      backboneActive: (row.backbone_active as "v4" | "v6") ?? null,
      backboneV4Healthy: null,
      backboneV6Healthy: null,
      lastCheckedAt: null,
      detail: row.last_apply_error,
    };
  }
  return JSON.parse(row.health_json) as RelayHealthSnapshot;
}

function toDto(row: RelayPairRow) {
  const config = redactRelayConfigForApi(parseConfig(row.config_json));
  return {
    id: row.id,
    name: row.name,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
    applyStatus: row.apply_status as RelayApplyStatus,
    backboneActive: row.backbone_active,
    health: healthFromRow(row),
    lastApplyError: row.last_apply_error,
    lastApplyAt: row.last_apply_at,
    stoppedAt: row.stopped_at,
    stopIncomplete: relayPairStopIncomplete(row.stopped_at, row.stopped_units_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasSecrets: row.secrets_ciphertext != null,
  };
}

export function relayRoutes(db: Database, opts: RelayRoutesOptions) {
  const conversion = legacyConversionRoutes(db, opts);
  const app = new Hono();

  app.get("/", (c) => {
    const rows = db.query<RelayPairRow, []>("SELECT * FROM relay_pairs ORDER BY id DESC").all();
    return c.json({ relayPairs: rows.map(toDto) });
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const entryProfileId = Number((body as { entryProfileId?: unknown }).entryProfileId);
    const exitProfileId = Number((body as { exitProfileId?: unknown }).exitProfileId);
    if (!Number.isInteger(entryProfileId) || !Number.isInteger(exitProfileId)) {
      return c.json({ error: "entryProfileId and exitProfileId required" }, 400);
    }
    const partial = (body as { config?: Partial<RelayPairConfig> }).config ?? {};
    const name =
      typeof (body as { name?: unknown }).name === "string"
        ? (body as { name: string }).name
        : partial.name ?? "RU entry relay";
    if (!partial.entryAddresses || !partial.exitAddresses) {
      return c.json({ error: "config.entryAddresses and config.exitAddresses required" }, 400);
    }
    const config = withDefaultRelayConfig({
      ...partial,
      name,
      entryAddresses: partial.entryAddresses,
      exitAddresses: partial.exitAddresses,
    });
    relayPairConfigSchema.parse(config);
    const secrets = await generateRelayPairSecrets();
    const enc = await encryptRelaySecrets(opts.masterKey, secrets);
    const result = db
      .query(
        `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        name,
        entryProfileId,
        exitProfileId,
        JSON.stringify(config),
        enc.ciphertext,
        enc.nonce,
      ) as { id: number };
    const chainId = ensureChainForRelayPair(db, entryProfileId, exitProfileId, name);
    await provisionPendingRelaySubscribersForChain({
      db,
      masterKey: opts.masterKey,
      sshExec: opts.sshExec,
      chainId,
      deferRelayApply: true,
    });
    const row = db
      .query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?")
      .get(result.id)!;
    return c.json({ relayPair: toDto(row) }, 201);
  });

  app.get("/:id", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    if (c.req.query("previewSharedChains") === "1") {
      const excludeChainRaw = c.req.query("chainId");
      const excludeChainId =
        excludeChainRaw != null && excludeChainRaw !== "" ? Number(excludeChainRaw) : undefined;
      const excludeChain =
        excludeChainId != null && Number.isInteger(excludeChainId) ? excludeChainId : undefined;
      return c.json({
        relayPair: toDto(row),
        sharedChains: listChainsSharingRelayPair(
          db,
          row.id,
          row.entry_profile_id,
          row.exit_profile_id,
          excludeChain,
        ),
      });
    }
    return c.json({ relayPair: toDto(row) });
  });

  app.get("/:id/render", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row || !row.secrets_ciphertext || !row.secrets_nonce) {
      return c.json({ error: "not found" }, 404);
    }
    const config = parseConfig(row.config_json);
    const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const side = c.req.query("side");
    const bundle =
      side === "entry"
        ? renderEntryRelayFiles(config, secrets)
        : side === "exit"
          ? renderExitRelayFiles(config, secrets)
          : { files: { ...renderEntryRelayFiles(config, secrets).files, ...renderExitRelayFiles(config, secrets).files } };
    return c.json({ files: Object.keys(bundle.files).sort() });
  });

  app.post("/:id/apply-plan", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    const config = parseConfig(row.config_json);
    let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext!, row.secrets_nonce!);
    secrets = await ensureRelaySecretsForRender(config, secrets);
    const renderCtx = isTieredIsolatedPair(config)
      ? buildRelayRenderContext({
          pairId: id,
          entryProfileId: row.entry_profile_id,
          exitProfileId: row.exit_profile_id,
          config,
        })
      : undefined;
    const pairIds = { pairId: id, entryProfileId: row.entry_profile_id, exitProfileId: row.exit_profile_id };
    const paths = {
      entry: relayBackupPathsForSide("entry", config, secrets, renderCtx, pairIds),
      exit: relayBackupPathsForSide("exit", config, secrets, renderCtx, pairIds),
    };
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const activeCdn = activeCdnFallback(config);
    const cdnPrereqs = activeCdn
      ? {
          installXray: !activeCdn.skipXrayService,
          installNginx: !activeCdn.skipNginxOrigin,
          installNftables: activeCdn.quotaGuardEnabled,
        }
      : undefined;
    const xrayTieredBackbone = usesXrayTieredBackbone(config);
    const backboneActive = (row.backbone_active as "v4" | "v6" | null) ?? (config.entryAddresses.ipv6 ? "v6" : "v4");
    const phaseOpts = {
      config,
      renderCtx,
      skipSidecarInstall: config.adoption?.skipSidecarInstallScript === true,
      skipExitSubsPipeline: config.adoption?.skipExitSubsPipeline === true,
      dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
      backboneActive,
      xrayTieredBackbone,
      cdnPrereqs:
        xrayTieredBackbone && !cdnPrereqs
          ? { installXray: true }
          : cdnPrereqs
            ? { ...cdnPrereqs, installXray: cdnPrereqs.installXray ?? xrayTieredBackbone }
            : undefined,
      healthProbe: {
        entryIpv4: config.entryAddresses.ipv4,
        entryIpv6: config.entryAddresses.ipv6,
        controlPort: config.backbone?.ratholeControlPort ?? 24680,
      },
    };
    const changedEntry = new Set(paths.entry);
    const changedExit = new Set(paths.exit);
    if (xrayTieredBackbone) {
      changedExit.add("/usr/local/etc/xray/backbone.json");
    }
    return c.json({
      entryPhases: buildEntryRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: paths.entry,
        changedPaths: changedEntry,
        ...phaseOpts,
      }),
      exitPhases: buildExitRelayApplyPhases({
        backupStamp: stamp,
        backupPaths: paths.exit,
        changedPaths: changedExit,
        ...phaseOpts,
      }),
    });
  });

  app.post("/:id/apply", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row || !row.secrets_ciphertext || !row.secrets_nonce) {
      return c.json({ error: "not found" }, 404);
    }
    if (row.stopped_at) {
      return relayChainStoppedJson(c);
    }
    const applyConfig = parseConfig(row.config_json);
    if (conversionBlocksStandardApply(applyConfig)) {
      return c.json(
        {
          error: "conversion_in_progress",
          message:
            "Use POST /api/relay-pairs/:id/convert-to-isolated/stage for parallel isolated apply during conversion.",
        },
        409,
      );
    }
    if (!opts.sshExec) {
      db.query("UPDATE relay_pairs SET apply_status = ?, last_apply_error = ?, updated_at = datetime('now') WHERE id = ?").run(
        "applied",
        null,
        id,
      );
      return c.json({
        relayPair: toDto(db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!),
        note: "sshExec not configured; marked applied for dry-run only",
      });
    }
    let force = false;
    try {
      const body = (await c.req.json()) as { force?: unknown };
      force = body?.force === true;
    } catch {
      // empty or non-JSON body is allowed
    }
    const prevStatus = row.apply_status;
    db.query("UPDATE relay_pairs SET apply_status = ? WHERE id = ?").run("applying", id);
    try {
      const { backupStamp, noop, sni443Degraded, unitRuntime } = await applyRelayPair({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
        force,
      });
      if (noop) {
        const cfg = JSON.parse(row.config_json) as RelayPairConfig;
        const nextOnNoop =
          cfg.adoption && prevStatus !== "applied" ? "applied" : (prevStatus ?? "applied");
        db.query(
          `UPDATE relay_pairs SET apply_status = ?, last_apply_checked_at = datetime('now') WHERE id = ?`,
        ).run(nextOnNoop, id);
      } else if (sni443Degraded) {
        db.query(
          `UPDATE relay_pairs SET apply_status = ?, last_apply_error = ?, last_apply_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
        ).run("degraded", sni443Degraded, id);
      } else {
        db.query(
          `UPDATE relay_pairs SET apply_status = ?, last_apply_error = NULL, last_apply_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
        ).run("applied", id);
        const appliedRow = db
          .query<{ config_json: string; entry_profile_id: number }, [number]>(
            "SELECT config_json, entry_profile_id FROM relay_pairs WHERE id = ?",
          )
          .get(id)!;
        const appliedCfg = relayPairConfigSchema.parse(JSON.parse(appliedRow.config_json));
        if (!sni443Degraded && appliedCfg.sni443?.enabled && opts.sshExec && opts.masterKey) {
          await reconcileEntryHostSni443Front({
            db,
            masterKey: opts.masterKey,
            entryProfileId: appliedRow.entry_profile_id,
            sshExec: opts.sshExec,
            stamp: `post-apply-${id}-${Date.now()}`,
            forceActiveInFrontPairIds: [id],
          });
        }
      }
      const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
      return c.json({
        relayPair: toDto(updated),
        backupStamp,
        noop: noop === true,
        unitRuntime: unitRuntime?.map((d) => ({
          unit: d.unit,
          action: d.action === "adopt" ? "adopted" : d.action,
          reason: d.reason,
        })),
      });
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "chain_stopped") {
        return relayChainStoppedJson(c);
      }
      const fetchPhaseFailed = /remote file fetch|missing on host|fetch incomplete/i.test(msg);
      const statusOnFail = fetchPhaseFailed ? (prevStatus ?? "applied") : "error";
      db.query("UPDATE relay_pairs SET apply_status = ?, last_apply_error = ?, updated_at = datetime('now') WHERE id = ?").run(
        statusOnFail,
        msg,
        id,
      );
      return c.json({ error: msg }, 500);
    } finally {
      const stuck = db.query<{ apply_status: string }, [number]>("SELECT apply_status FROM relay_pairs WHERE id = ?").get(
        id,
      );
      if (stuck?.apply_status === "applying") {
        db.query("UPDATE relay_pairs SET apply_status = ? WHERE id = ?").run(prevStatus ?? "applied", id);
      }
    }
  });

  app.post("/:id/stop", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    try {
      const result = await stopRelayPair({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
      });
      const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
      return c.json({ relayPair: toDto(updated), ...result });
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      if (e instanceof RelayPairStopStartError) {
        return c.json(
          { error: e.message, code: e.code, side: e.side, unit: e.unit },
          relayPairStopStartHttpStatus(e.code),
        );
      }
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.post("/:id/rotate-ports", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    const config = parseConfig(row.config_json);
    if (!isIsolatedRelayPair(config)) {
      return c.json(
        {
          error:
            "Port rotation is only supported for isolated relay pairs with allocatedPorts. Legacy pairs must be migrated before rotating ports.",
        },
        400,
      );
    }
    try {
      const body = (await readJson(c)) as { rotateSharedBackbone?: boolean } | null;
      const shareBackbone = config.shareBackbone ?? true;
      const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
      const cdn = effectiveCdnFallback(db, config);
      const allocatedPorts = rotatePublicPortsForPair(db, {
        pairId: id,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        shareBackbone,
        yahooEnabled: services.some((s) => s.name === "yahoo"),
        yahooSlitokEnabled: services.some((s) => s.name === "yahoo_slitok"),
        cdnFallbackEnabled: Boolean(cdn),
        effectiveBackboneMode: resolvePairEffectiveBackboneMode(
          db,
          row.entry_profile_id,
          row.exit_profile_id,
          config,
        ),
        rotateSharedBackbone: Boolean(body?.rotateSharedBackbone),
      });
      const updatedConfig = relayPairConfigSchema.parse({ ...config, allocatedPorts });
      db.query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`).run(
        JSON.stringify(updatedConfig),
        id,
      );
      void afterSubscriptionCacheMutation(db, opts.masterKey);
      return c.json({ allocatedPorts });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.post("/:id/start", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    try {
      const result = await startRelayPair({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
      });
      const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
      return c.json({ relayPair: toDto(updated), ...result });
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      if (e instanceof RelayPairStopStartError) {
        return c.json(
          { error: e.message, code: e.code, side: e.side, unit: e.unit },
          relayPairStopStartHttpStatus(e.code),
        );
      }
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.get("/:id/diff", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    try {
      const diff = await relayDryRunDiff({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
      });
      return c.json(diff);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.post("/:id/import", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    if (isRelayPairStopped(db, id)) return relayChainStoppedJson(c);
    const body = await readJson(c);
    const importSubscribers = Boolean((body as { importSubscribers?: boolean } | null)?.importSubscribers);
    try {
      const result = await relayImportLive({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
        importSubscribers,
      });
      const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
      return c.json({ relayPair: toDto(updated), ...result });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.post("/:id/teardown", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!requireConfirm(body)) return c.json({ error: "confirm:true required" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    return withRelayPairMutationLock(id, async () => {
    if (opts.sshExec) {
      try {
      const entryProfile = db
        .query<{ host: string; ssh_port: number; ssh_user: string; ssh_password_ciphertext: Uint8Array; ssh_password_nonce: Uint8Array }, [number]>(
          "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
        )
        .get(row.entry_profile_id);
      const exitProfile = db
        .query<{ host: string; ssh_port: number; ssh_user: string; ssh_password_ciphertext: Uint8Array; ssh_password_nonce: Uint8Array }, [number]>(
          "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
        )
        .get(row.exit_profile_id);
      if (entryProfile && exitProfile) {
        const config = parseConfig(row.config_json);
        const scope = pairTeardownScope(db, id, row.entry_profile_id, row.exit_profile_id, config);
        const entryCred = await decryptSshCredential(
          opts.masterKey,
          entryProfile.ssh_password_ciphertext,
          entryProfile.ssh_password_nonce,
        );
        const exitCred = await decryptSshCredential(
          opts.masterKey,
          exitProfile.ssh_password_ciphertext,
          exitProfile.ssh_password_nonce,
        );
        const [entryEp, exitEp] = await Promise.all([
          resolveProfileSshEndpoint(db, row.entry_profile_id, {
            host: entryProfile.host,
            port: entryProfile.ssh_port,
          }),
          resolveProfileSshEndpoint(db, row.exit_profile_id, {
            host: exitProfile.host,
            port: exitProfile.ssh_port,
          }),
        ]);
        const entrySsh = {
          host: entryEp.host,
          port: entryEp.port,
          user: entryProfile.ssh_user,
          credential: entryCred,
        };
        const exitSsh = {
          host: exitEp.host,
          port: exitEp.port,
          user: exitProfile.ssh_user,
          credential: exitCred,
        };
        for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
          await assertCanMutateProfile(db, opts.masterKey, opts.sshExec, profileId);
        }
        await removeRelayPairCdnMarkerIfPresent({
          db,
          masterKey: opts.masterKey,
          relayPairId: id,
          sshExec: opts.sshExec,
        });
        await opts.sshExec({
          ...entrySsh,
          remoteScript: buildChainTeardownScript(config, "entry", entryProfile.ssh_port, scope),
          timeoutMs: 120_000,
        });
        const cdnPlan = buildEmbeddedCdnTeardownPlan(db, id, config);
        const cdnExitShell = await renderManagedCdnTeardownShellForExit(
          db,
          opts.masterKey,
          id,
          row.exit_profile_id,
          config,
        );
        const skipNginxPaths =
          cdnPlan?.managed && cdnPlan.nginxConfName
            ? [`/etc/nginx/conf.d/${cdnPlan.nginxConfName}`]
            : undefined;
        await opts.sshExec({
          ...exitSsh,
          remoteScript: buildChainTeardownScript(config, "exit", exitProfile.ssh_port, scope, {
            exitAppendShell: cdnExitShell,
            skipNginxPaths,
          }),
          timeoutMs: 120_000,
        });
        releasePortsForPair(db, id, {
          releaseSharedBackboneIfUnused: scope.includeSharedBackbone,
          entryProfileId: row.entry_profile_id,
          exitProfileId: row.exit_profile_id,
        });
        deletePairSniAllocations(db, id);
        if (opts.sshExec && opts.masterKey) {
          await reconcileEntryHostSni443Front({
            db,
            masterKey: opts.masterKey,
            entryProfileId: row.entry_profile_id,
            sshExec: opts.sshExec,
            stamp: `teardown-${id}-${Date.now()}`,
          });
        }
      }
      } catch (e) {
        const fenced = mapPanelFenceError(c, e);
        if (fenced) return fenced;
        throw e;
      }
    }
    clearRelayPairStoppedState(db, id);
    db.query("UPDATE relay_pairs SET apply_status = ?, updated_at = datetime('now') WHERE id = ?").run("removed", id);
    return c.json({ ok: true });
    });
  });

  app.get("/:id/health", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    try {
      const health = await probeRelayPairHealth({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
      });
      return c.json({ health });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.get("/:id/backbone-status", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    try {
      const status = await fetchRelayBackboneChainStatus({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        sshExec: opts.sshExec,
        force: refresh,
      });
      if (!status) return c.json({ error: "backbone status not available for this pair" }, 404);
      return c.json({ status });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: msg }, 500);
    }
  });

  app.get("/:id/backups", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const rows = db
      .query<{ stamp: string; side: string; created_at: string }, [number]>(
        `SELECT stamp, side, created_at FROM relay_backups WHERE relay_pair_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(id);
    return c.json({ backups: rows });
  });

  app.post("/:id/rollback", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    if (!opts.sshExec) return c.json({ error: "ssh not configured" }, 503);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    if (!requireConfirm(body)) return c.json({ error: "confirm:true required" }, 400);
    const stamp = (body as { stamp?: string }).stamp;
    if (!stamp) return c.json({ error: "stamp required" }, 400);
    const side = (body as { side?: string }).side ?? "both";
    if (side !== "entry" && side !== "exit" && side !== "both") return c.json({ error: "invalid side" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    if (row.stopped_at) return relayChainStoppedJson(c);
    try {
      await rollbackRelayPair({
        db,
        masterKey: opts.masterKey,
        relayPairId: id,
        stamp,
        side,
        sshExec: opts.sshExec,
      });
      const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
      return c.json({ relayPair: toDto(updated) });
    } catch (e) {
      const fenced = mapPanelFenceError(c, e);
      if (fenced) return fenced;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "chain_stopped") return relayChainStoppedJson(c);
      return c.json({ error: msg }, 500);
    }
  });

  app.get("/:id/subscribers", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const rows = listRelaySubscriberAdminRows(db, id);
    return c.json({
      subscribers: rows.map((r) => ({
        id: r.id,
        displayName: r.display_name,
        token: r.token,
        disabled: r.disabled === 1,
        hasAmneziawg: r.has_amneziawg,
        trafficUpload: r.traffic_upload,
        trafficDownload: r.traffic_download,
        trafficTotal: r.traffic_total,
        trafficExpire: r.traffic_expire,
      })),
    });
  });

  app.post("/:id/exit-panel-credentials", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const panelHostname = String((body as { panelHostname?: string }).panelHostname ?? "").trim();
    const adminUsername = String((body as { panelAdminUsername?: string }).panelAdminUsername ?? "").trim();
    const adminPassword = String((body as { panelAdminPassword?: string }).panelAdminPassword ?? "");
    const panelWebBasePath =
      (body as { panelWebBasePath?: string | null }).panelWebBasePath ?? undefined;
    const panelHttpsPort = (body as { panelHttpsPort?: number | null }).panelHttpsPort;
    if (!panelHostname || !adminUsername || !adminPassword) {
      return c.json({ error: "panelHostname, panelAdminUsername, panelAdminPassword required" }, 400);
    }
    const row = db
      .query<{ exit_profile_id: number }, [number]>("SELECT exit_profile_id FROM relay_pairs WHERE id = ?")
      .get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    const profile = db
      .query<{ host: string; panel_hostname: string }, [number]>(
        "SELECT host, panel_hostname FROM vpn_profiles WHERE id = ?",
      )
      .get(row.exit_profile_id);
    if (!profile) return c.json({ error: "exit profile not found" }, 404);
    const resolved = resolvePanelHostname({ host: profile.host, panel: panelHostname });
    if (!resolved.ok) return c.json({ error: resolved.message }, 400);
    const panelUrl = buildPanelHttpsUrl(
      resolved.panel,
      typeof panelWebBasePath === "string" ? panelWebBasePath : null,
      panelHttpsPort ?? null,
    );
    if (!panelUrl) return c.json({ error: "invalid panel URL" }, 400);
    try {
      await loginCookie({
        panelBaseUrl: panelUrl,
        adminUsername,
        adminPassword,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: `panel login failed: ${msg}` }, 400);
    }
    const enc = await encryptXuiSecretsJson(opts.masterKey, {
      v: 1,
      adminUsername,
      adminPassword,
    });
    db.query(
      `UPDATE vpn_profiles SET panel_hostname = ?, xui_web_base_path = ?, xui_panel_port = ?,
        xui_secrets_ciphertext = ?, xui_secrets_nonce = ?, operational_status = 'working',
        updated_at = datetime('now') WHERE id = ?`,
    ).run(
      resolved.panel,
      typeof panelWebBasePath === "string" ? panelWebBasePath : null,
      panelHttpsPort ?? null,
      enc.ciphertext,
      enc.nonce,
      row.exit_profile_id,
    );
    return c.json({ ok: true });
  });

  app.post("/:id/subscribers", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const displayName = (body as { displayName?: string }).displayName;
    if (!displayName) return c.json({ error: "displayName required" }, 400);
    const pairRow = db.query<
      { config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array; exit_profile_id: number; apply_status: string },
      [number]
    >("SELECT config_json, secrets_ciphertext, secrets_nonce, exit_profile_id, apply_status FROM relay_pairs WHERE id = ?").get(id);
    if (!pairRow?.secrets_ciphertext) return c.json({ error: "relay pair has no secrets" }, 409);
    const pairConfig = parseConfig(pairRow.config_json);
    if (pairRow.apply_status === "applied") {
      const blocked = subscriberApplyBlockedReason({
        config: pairConfig,
        sshExec: opts.sshExec,
        exitPanelOperational: exitProfilePanelReady(db, pairRow.exit_profile_id),
        dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
      });
      if (blocked) return c.json({ error: blocked }, 409);
    }
    const token =
      typeof (body as { token?: string }).token === "string"
        ? (body as { token: string }).token
        : crypto.randomUUID();
    let pairSecrets = await decryptRelaySecrets(opts.masterKey, pairRow.secrets_ciphertext, pairRow.secrets_nonce);
    if (!pairConfig.adoption && !pairSecrets.panelRealityByTag?.["relay-vision"]) {
      pairSecrets = await ensureVisionRealityMaterial(pairSecrets);
      const enc = await encryptRelaySecrets(opts.masterKey, pairSecrets);
      db.query(
        "UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(enc.ciphertext, enc.nonce, id);
    }
    const customXray = (body as { xray?: unknown }).xray;
    const customLinks = (body as { linksB64Lines?: string }).linksB64Lines;
    const entryRouting = loadChainRoutingForRelayPair(db, id).entry;
    const built =
      customXray || customLinks
        ? null
        : enrichRelaySubscriberArtifacts(
            pairConfig,
            pairSecrets,
            { displayName, token },
            buildRelaySubscriberArtifacts(pairConfig, pairSecrets, {
              displayName,
              token,
              amneziawgConfig: (body as { amneziawgConfig?: string }).amneziawgConfig,
              entryRouting,
            }),
            { db, pairId: id },
          );
    const links = customLinks ?? built?.linksB64Lines ?? "";
    const xrayJson = JSON.stringify(customXray ?? built?.xray ?? { routing: { rules: [{ balancerTag: "auto" }] } });
    const singboxJson = JSON.stringify(
      (body as { singbox?: unknown }).singbox ??
        built?.singbox ?? {
          dns: { servers: [{ type: "udp", tag: "local", server: "1.1.1.1" }], rules: [] },
          route: { rules: [], final: "direct" },
        },
    );
    const clashJson = built?.clash ? JSON.stringify(built.clash) : null;
    const awg = built?.amneziawgConfig ?? (body as { amneziawgConfig?: string }).amneziawgConfig ?? null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const subRowId = insertRelaySubscriber(db, {
        relayPairId: id,
        displayName,
        token,
        linksB64Lines: links,
        xrayJson,
        singboxJson,
        clashJson,
        amneziawgConfig: awg,
        disabled: 0,
      });
      const r = { id: subRowId };
      const deploy = await deploySubscriberChange(opts, db, id, { kind: "add", subId: r.id });
      if (deploy.blocked) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.blocked }, 409);
      }
      if (deploy.error) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.error }, 500);
      }
      db.exec("COMMIT");
      return c.json({ id: r.id, token }, 201);
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });

  app.patch("/:id/subscribers/:subId", async (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const displayName = (body as { displayName?: string }).displayName;
    const disabled = (body as { disabled?: boolean }).disabled;
    if (displayName === undefined && disabled === undefined) {
      return c.json({ error: "no fields to update" }, 400);
    }
    const pairRow = db
      .query<{ config_json: string; exit_profile_id: number }, [number]>(
        "SELECT config_json, exit_profile_id FROM relay_pairs WHERE id = ?",
      )
      .get(id);
    if (!pairRow) return c.json({ error: "not found" }, 404);
    const applyRow = db
      .query<{ apply_status: string }, [number]>("SELECT apply_status FROM relay_pairs WHERE id = ?")
      .get(id);
    if (applyRow?.apply_status === "applied") {
      const blocked = subscriberApplyBlockedReason({
        config: parseConfig(pairRow.config_json),
        sshExec: opts.sshExec,
        exitPanelOperational: exitProfilePanelReady(db, pairRow.exit_profile_id),
        dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
      });
      if (blocked) return c.json({ error: blocked }, 409);
    }
    const existing = db
      .query<{ id: number; display_name: string; disabled: number }, [number, number]>(
        `SELECT id, display_name, disabled FROM relay_subscribers WHERE id = ? AND relay_pair_id = ?`,
      )
      .get(subId, id);
    if (!existing) return c.json({ error: "not found" }, 404);
    const nameUnchanged = displayName === undefined || displayName === existing.display_name;
    const disabledUnchanged =
      disabled === undefined || (disabled ? 1 : 0) === existing.disabled;
    if (nameUnchanged && disabledUnchanged) {
      return c.json({ ok: true, noop: true });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      if (displayName !== undefined && displayName !== existing.display_name) {
        db.query(`UPDATE relay_subscribers SET display_name = ?, updated_at = datetime('now') WHERE id = ?`).run(
          displayName,
          subId,
        );
      }
      let mutation: RelaySubscriberMutation = { kind: "update", subId };
      if (disabled !== undefined) {
        db.query(`UPDATE relay_subscribers SET disabled = ?, updated_at = datetime('now') WHERE id = ?`).run(
          disabled ? 1 : 0,
          subId,
        );
        mutation = { kind: "disable", subId, enabled: !disabled };
      }
      if (mutation.kind === "update") {
        db.exec("COMMIT");
        return c.json({ ok: true, noop: true });
      }
      const deploy = await deploySubscriberChange(opts, db, id, mutation);
      if (deploy.blocked) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.blocked }, 409);
      }
      if (deploy.error) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.error }, 500);
      }
      db.exec("COMMIT");
      return c.json({ ok: true });
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });

  app.delete("/:id/subscribers/:subId", async (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const pairRow = db
      .query<{ config_json: string; exit_profile_id: number }, [number]>(
        "SELECT config_json, exit_profile_id FROM relay_pairs WHERE id = ?",
      )
      .get(id);
    if (!pairRow) return c.json({ error: "not found" }, 404);
    const applyRow = db
      .query<{ apply_status: string }, [number]>("SELECT apply_status FROM relay_pairs WHERE id = ?")
      .get(id);
    if (applyRow?.apply_status === "applied") {
      const blocked = subscriberApplyBlockedReason({
        config: parseConfig(pairRow.config_json),
        sshExec: opts.sshExec,
        exitPanelOperational: exitProfilePanelReady(db, pairRow.exit_profile_id),
        dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
      });
      if (blocked) return c.json({ error: blocked }, 409);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = getRelaySubscriberRowById(db, subId);
      if (!existing || existing.relay_pair_id !== id) {
        db.exec("ROLLBACK");
        return c.json({ error: "not found" }, 404);
      }
      const r = db
        .query(`DELETE FROM relay_subscribers WHERE id = ? AND relay_pair_id = ?`)
        .run(subId, id);
      if (r.changes === 0) {
        db.exec("ROLLBACK");
        return c.json({ error: "not found" }, 404);
      }
      const deploy = await deploySubscriberChange(opts, db, id, {
        kind: "remove",
        subId,
        token: existing.token,
        displayName: existing.display_name,
      });
      if (deploy.blocked) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.blocked }, 409);
      }
      if (deploy.error) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.error }, 500);
      }
      db.exec("COMMIT");
      return c.json({ ok: true });
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });

  app.post("/:id/subscribers/:subId/rotate-token", async (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const pairRow = db.query<
      { config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array; exit_profile_id: number },
      [number]
    >("SELECT config_json, secrets_ciphertext, secrets_nonce, exit_profile_id FROM relay_pairs WHERE id = ?").get(id);
    if (!pairRow?.secrets_ciphertext) return c.json({ error: "relay pair has no secrets" }, 409);
    const applyRow = db
      .query<{ apply_status: string }, [number]>("SELECT apply_status FROM relay_pairs WHERE id = ?")
      .get(id);
    if (applyRow?.apply_status === "applied") {
      const blocked = subscriberApplyBlockedReason({
        config: parseConfig(pairRow.config_json),
        sshExec: opts.sshExec,
        exitPanelOperational: exitProfilePanelReady(db, pairRow.exit_profile_id),
        dockerE2e: process.env.RELAY_E2E_LOCAL_XRAY === "1",
      });
      if (blocked) return c.json({ error: blocked }, 409);
    }
    const existing = getRelaySubscriberRowById(db, subId);
    if (!existing || existing.relay_pair_id !== id) return c.json({ error: "not found" }, 404);
    const previousToken = existing.token;
    const token = crypto.randomUUID();
    db.exec("BEGIN IMMEDIATE");
    try {
      updateRelaySubscriberToken(db, subId, token);
      const config = parseConfig(pairRow.config_json);
      const pairSecrets = await decryptRelaySecrets(opts.masterKey, pairRow.secrets_ciphertext, pairRow.secrets_nonce);
      const deploy = await deploySubscriberChange(opts, db, id, {
        kind: "rotate",
        subId,
        previousToken,
      });
      if (deploy.blocked) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.blocked }, 409);
      }
      if (deploy.error) {
        db.exec("ROLLBACK");
        return c.json({ error: deploy.error }, 500);
      }
      db.exec("COMMIT");
      return c.json({ token });
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });

  app.get("/:id/subscribers/:subId/subscription-url", (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const pair = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!pair) return c.json({ error: "not found" }, 404);
    if (pair.stopped_at) return relayChainStoppedJson(c);
    const sub = getRelaySubscriberRowById(db, subId);
    if (!sub || sub.relay_pair_id !== id) return c.json({ error: "not found" }, 404);
    const config = parseConfig(pair.config_json);
    if (isIsolatedRelayPair(config)) {
      return c.json(
        {
          error:
            "This relay pair uses unified panel subscriptions; use the user's global /sub/ subscription URL instead of a per-pair relay URL.",
        },
        409,
      );
    }
    const host = config.entryAddresses.ipv4;
    const port = config.reserved?.subscriptionHttpsPort ?? 8443;
    return c.json({
      subscriptionUrl: buildRelaySubscriptionUrl(host, port, sub.token),
    });
  });

  app.get("/:id/subscribers/:subId/amneziawg", (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    if (isRelayPairStopped(db, id)) return relayChainStoppedJson(c);
    const row = getRelaySubscriberRowById(db, subId);
    if (!row || row.relay_pair_id !== id) return c.json({ error: "not found" }, 404);
    return c.json({ config: row[RELAY_SUBSCRIBER_AMNEZIA_FIELD] });
  });

  app.put("/:id/subscribers/:subId/amneziawg", async (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    const config = (body as { config?: string | null })?.config ?? null;
    const existingSub = getRelaySubscriberRowById(db, subId);
    if (!existingSub || existingSub.relay_pair_id !== id) return c.json({ error: "not found" }, 404);
    updateRelaySubscriberAmneziawgConfig(db, id, subId, config);
    return c.json({ ok: true });
  });

  app.get("/:id/subscribers/:subId/bundle", (c) => {
    const id = parseId(c.req.param("id"));
    const subId = parseId(c.req.param("subId"));
    if (id === null || subId === null) return c.json({ error: "invalid id" }, 400);
    const stopped = db.query<{ stopped_at: string | null }, [number]>("SELECT stopped_at FROM relay_pairs WHERE id = ?").get(id);
    if (stopped?.stopped_at) return relayChainStoppedJson(c);
    const row = getRelaySubscriberDetailRowById(db, subId);
    if (!row || row.relay_pair_id !== id) return c.json({ error: "not found" }, 404);
    const ua = c.req.header("User-Agent") ?? "";
    const suffix = c.req.query("format");
    const format = pickSubscriptionFormat(ua, suffix);
    const bundle = buildUserSubscriptionBundle({
      name: row.display_name,
      token: row.token,
      upload: row.traffic_upload ?? 0,
      download: row.traffic_download ?? 0,
      total: row.traffic_total ?? 0,
      expire: row.traffic_expire ?? 0,
      subTxtBody: row[RELAY_SUBSCRIBER_LINKS_FIELD],
      xray: JSON.parse(row[RELAY_SUBSCRIBER_XRAY_FIELD]),
      singbox: JSON.parse(row[RELAY_SUBSCRIBER_SINGBOX_FIELD]),
      clash: row[RELAY_SUBSCRIBER_CLASH_FIELD]
        ? JSON.parse(row[RELAY_SUBSCRIBER_CLASH_FIELD]!)
        : undefined,
    });
    const file = SUBSCRIPTION_FORMAT_FILES[format];
    const body = bundle[file.filename as keyof typeof bundle] ?? bundle["sub.txt"];
    const meta = JSON.parse(bundle["meta.json"]) as {
      name: string;
      upload: number;
      download: number;
      total: number;
      expire: number;
    };
    const profileTitleB64 = Buffer.from(meta.name, "utf8").toString("base64");
    const dispName = meta.name.replace(/"/g, "");
    return c.text(body ?? "", 200, {
      "X-Sub-Format": format,
      Vary: "User-Agent",
      "Content-Type": file.contentType,
      "Content-Disposition": `attachment; filename="${dispName}"`,
      "Cache-Control": "no-store",
      "profile-title": `base64:${profileTitleB64}`,
      "profile-update-interval": "1",
      "subscription-userinfo": `upload=${meta.upload}; download=${meta.download}; total=${meta.total}; expire=${meta.expire}`,
    });
  });

  app.get("/:id/cdn-fallback/instructions", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const reveal = c.req.query("revealSecrets") === "1";
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row?.secrets_ciphertext || !row.secrets_nonce) return c.json({ error: "not found" }, 404);
    const config = parseConfig(row.config_json);
    const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const instructions = buildCdnProviderInstructions(config, secrets, { revealSecrets: reveal });
    if (!instructions) return c.json({ error: "cdn fallback not configured" }, 404);
    return c.json({
      instructions,
      secretsPreview: {
        edgeToken: reveal ? secrets.cdnEdgeTokenHex : maskSecret(secrets.cdnEdgeTokenHex ?? ""),
        vlessencClientEncryption: reveal
          ? secrets.cdnVlessencClientEncryption
          : maskSecret(secrets.cdnVlessencClientEncryption ?? "", 8),
      },
    });
  });


  app.patch("/:id/tls-profiles", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    let config = parseConfig(row.config_json);
    const raw = body as {
      profileNamePrefix?: unknown;
      xrealityEntryPort?: unknown;
      shareBackbone?: unknown;
      backboneNetworkMode?: unknown;
      sni443?: { enabled?: unknown; protocols?: unknown; overrides?: unknown };
      sidecarTls?: {
        verified?: unknown;
        domain?: unknown;
        certPath?: unknown;
        keyPath?: unknown;
        entryCertPath?: unknown;
        entryKeyPath?: unknown;
      };
    };
    if (typeof raw.profileNamePrefix === "string" && raw.profileNamePrefix.trim()) {
      config = { ...config, profileNamePrefix: raw.profileNamePrefix.trim() };
    }
    if (typeof raw.shareBackbone === "boolean") {
      config = { ...config, shareBackbone: raw.shareBackbone };
    }
    if (
      raw.backboneNetworkMode === "inherit" ||
      raw.backboneNetworkMode === "auto" ||
      raw.backboneNetworkMode === "free" ||
      raw.backboneNetworkMode === "censored"
    ) {
      config = { ...config, backboneNetworkMode: raw.backboneNetworkMode };
    }
    if (typeof raw.xrealityEntryPort === "number" && Number.isInteger(raw.xrealityEntryPort) && raw.xrealityEntryPort >= 1 && raw.xrealityEntryPort <= 65535) {
      const services = (config.ratholeServices ?? []).map((s) =>
        s.name === "xreality" ? { ...s, entryBindPort: raw.xrealityEntryPort as number } : s,
      );
      config = { ...config, ratholeServices: services };
    }
    if (raw.sni443 && typeof raw.sni443 === "object") {
      const s = raw.sni443;
      const prev = config.sni443 ?? { enabled: false };
      const enabled = typeof s.enabled === "boolean" ? s.enabled : prev.enabled;
      const protocols = Array.isArray(s.protocols)
        ? (s.protocols as unknown[]).filter(
            (p): p is "vision" | "yahoo" | "xreality" | "selfsteal" =>
              p === "vision" || p === "yahoo" || p === "xreality" || p === "selfsteal",
          )
        : prev.protocols;
      const overrides =
        s.overrides && typeof s.overrides === "object"
          ? (s.overrides as Record<string, string>)
          : prev.overrides;
      config = {
        ...config,
        sni443: enabled || protocols || overrides
          ? { ...prev, enabled, ...(protocols?.length ? { protocols } : {}), ...(overrides ? { overrides } : {}) }
          : undefined,
      };
      if (!enabled) {
        const { sni443: _, ...rest } = config;
        config = rest as RelayPairConfig;
      }
    }
    if (raw.sidecarTls && typeof raw.sidecarTls === "object") {
      const st = raw.sidecarTls;
      const optStr = (v: unknown, prev?: string) =>
        v === undefined ? prev : typeof v === "string" && v.trim() ? v.trim() : undefined;
      const nextTls = {
        verified: typeof st.verified === "boolean" ? st.verified : Boolean(config.sidecarTls?.verified),
        domain: optStr(st.domain, config.sidecarTls?.domain),
        certPath: optStr(st.certPath, config.sidecarTls?.certPath),
        keyPath: optStr(st.keyPath, config.sidecarTls?.keyPath),
        entryCertPath: optStr(st.entryCertPath, config.sidecarTls?.entryCertPath),
        entryKeyPath: optStr(st.entryKeyPath, config.sidecarTls?.entryKeyPath),
      };
      if (nextTls.verified && !nextTls.domain) {
        return c.json({ error: "domain is required when verified TLS is enabled" }, 400);
      }
      const certPathChanged = nextTls.certPath !== config.sidecarTls?.certPath;
      const keyPathChanged = nextTls.keyPath !== config.sidecarTls?.keyPath;
      if (certPathChanged || keyPathChanged) {
        const { sidecarCertSha256, ...configWithoutPin } = config;
        config = { ...configWithoutPin, sidecarTls: nextTls };
      } else {
        config = { ...config, sidecarTls: nextTls };
      }
    }
    relayPairConfigSchema.parse(config);
    db.query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`).run(
      JSON.stringify(config),
      id,
    );
    const updated = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
    return c.json({ relayPair: toDto(updated) });
  });

  app.patch("/:id/cdn-fallback", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const body = await readJson(c);
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row?.secrets_ciphertext || !row.secrets_nonce) return c.json({ error: "not found" }, 404);
    let config = parseConfig(row.config_json);
    let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const patchRaw =
      "cdnFallback" in (body as { cdnFallback?: unknown })
        ? (body as { cdnFallback?: unknown }).cdnFallback
        : body;
  try {
    const parsedPatch =
      patchRaw === null
        ? { success: true as const, data: null }
        : cdnFallbackEndpointSchema.partial().safeParse(stripClientOnlyCdnPatch(patchRaw as Record<string, unknown>));
    if (!parsedPatch.success) {
      return c.json({ error: "Invalid cdnFallback configuration" }, 400);
    }
    const patch = parsedPatch.data;
    if (
      patch &&
      typeof patch === "object" &&
      patch.enabled === true &&
      typeof patch.deliveryDomain === "string" &&
      !patch.deliveryDomain.trim()
    ) {
      return c.json({ error: "deliveryDomain required when enabling CDN fallback" }, 400);
    }
    const rawSecrets = (body as { secrets?: Record<string, unknown> }).secrets;
    if (rawSecrets && typeof rawSecrets === "object") {
      if (typeof rawSecrets.cdnEdgeTokenHex === "string" && rawSecrets.cdnEdgeTokenHex.trim()) {
        secrets = { ...secrets, cdnEdgeTokenHex: rawSecrets.cdnEdgeTokenHex.trim() };
      }
      if (typeof rawSecrets.cdnVlessencServerDecryption === "string" && rawSecrets.cdnVlessencServerDecryption.trim()) {
        secrets = { ...secrets, cdnVlessencServerDecryption: rawSecrets.cdnVlessencServerDecryption.trim() };
      }
      if (typeof rawSecrets.cdnVlessencClientEncryption === "string" && rawSecrets.cdnVlessencClientEncryption.trim()) {
        secrets = { ...secrets, cdnVlessencClientEncryption: rawSecrets.cdnVlessencClientEncryption.trim() };
      }
    }
    const updated = await persistRelayPairCdnUpdate(db, opts.masterKey, {
      relayPairId: id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config,
      secrets,
      patch,
    });
    relayPairConfigSchema.parse(updated.config);
    await writeRelayPairConfigAndSecrets(db, opts.masterKey, id, updated.config, updated.secrets);
    const refreshed = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id)!;
    return c.json({ relayPair: toDto(refreshed), secretsGenerated: updated.secretsGenerated });
  } catch (e) {
    if (e instanceof CdnValidationError) {
      return c.json({ error: e.message }, 400);
    }
    if (e instanceof CdnDomainConflictError) {
      return c.json({ error: e.message }, 409);
    }
    throw e;
  }
  });

  app.post("/:id/cdn-fallback/probe", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid id" }, 400);
    const row = db.query<RelayPairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(id);
    if (!row) return c.json({ error: "not found" }, 404);
    const config = parseConfig(row.config_json);
    if (!config.cdnFallback?.enabled) return c.json({ error: "cdn fallback disabled" }, 400);
    if (!opts.sshExec) {
      return c.json({
        ok: false,
        message: "SSH not configured; run /usr/local/sbin/vpn-cdn-probe.sh on the exit host manually.",
      });
    }
    const exitProfile = db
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
        "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
      )
      .get(row.exit_profile_id);
    if (!exitProfile) return c.json({ error: "exit profile not found" }, 404);
    const credential = await decryptSshCredential(
      opts.masterKey,
      exitProfile.ssh_password_ciphertext,
      exitProfile.ssh_password_nonce,
    );
    const exitEp = await resolveProfileSshEndpoint(db, row.exit_profile_id, {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
    });
    const r = await opts.sshExec({
      host: exitEp.host,
      port: exitEp.port,
      user: exitProfile.ssh_user,
      credential,
      timeoutMs: 45_000,
      remoteScript: (() => {
        const probePath = cdnProbeRemotePath(config).replace(/'/g, "'\\''");
        return `set -euo pipefail
PROBE='${probePath}'
if [ ! -x "$PROBE" ]; then
  echo "CDN probe script not deployed yet — click Apply first." >&2
  exit 127
fi
bash "$PROBE"
`;
      })(),
    });
    return c.json({
      ok: r.code === 0,
      exitCode: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      message:
        r.code === 0
          ? "CDN probe succeeded."
          : r.code === 127
            ? "vpn-cdn-probe.sh is not deployed yet — click Apply first."
            : `CDN probe exited with code ${r.code}.`,
    });
  });

  app.route("/", conversion);

  return app;
}