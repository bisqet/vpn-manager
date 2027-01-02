import type { Database } from "bun:sqlite";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { buildExitSubsSftpFiles } from "./relayExitSubsDeploy";
import { isIsolatedRelayPair, isTieredIsolatedPair } from "./isolatedRelay";
import { backboneLayout } from "./relayBackboneLayout";
import { buildRelayRenderContext } from "./relayRenderContext";
import { loadChainRoutingForRelayPair } from "./chainRoutingCompile";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { fetchRemoteFiles } from "./relayRemote";
import type { SshExecFn } from "../vpn/sshExec";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { EffectiveBackboneNetworkMode } from "../vpn/networkEnvironment";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { ensureBackboneRealityMaterial, ensureExitXrayMaterials, ensureVisionRealityMaterial } from "./keys";
import { ensureAwgServerKeys } from "./relayAmneziaWg";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { backboneStatePath } from "./relayRenderContext";
import {
  buildBackboneLadderForMode,
  buildDefaultBackboneLadder,
  type BackboneLadderOpts,
} from "./xrayTieredBackbone/ladder";
import { backboneTlsLadderOpts } from "./xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan, userSuppliedCustomTier2Domain } from "./xrayTieredBackbone/tier2Domain";
import { resolvePersistedHealthyActiveTier } from "./xrayTieredBackbone/backboneRouting";
import { EXIT_DEPLOY_ACTIVE_PATHS, renderedRelayRemotePaths } from "./relayApplyPaths";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";
import { listRelaySubscribers } from "./relaySubscriberDb";
import {
  buildAdoptedSubscriberApplyPatches,
  buildProvisionSubscriberExitFiles,
  type RelaySubscriberMutation,
} from "./relaySubscriberDesired";
import { appendCdnFallbackExitFiles } from "./cdnFallback/render";
import { conversionReusesLegacyTier2Vhost } from "./legacyConversion/tier2Reuse";
import { loadSni443IntoRenderContext } from "./sni443/resolveSni";

const e2eXrayPath = "/usr/local/etc/xray/e2e-config.json";

export type RelayRenderedDesiredBundle = {
  entryDesired: Record<string, string>;
  exitDesired: Record<string, string>;
  secrets: RelayPairSecrets;
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined;
  pairIds: { pairId: number; entryProfileId: number; exitProfileId: number };
  effectiveBackboneMode: EffectiveBackboneNetworkMode | undefined;
  /** Exit subs pipeline remote paths (for SSH actual prefetch after render). */
  exitSubsRemotePaths?: string[];
};

/** Render entry/exit desired files locally (no SSH) — same path as stage apply / {@link buildRelayDesiredState}. */
export async function buildRelayRenderedDesiredFiles(opts: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  onHostFiles?: Record<string, string>;
  entryOnHostFiles?: Record<string, string>;
  /** When false, skip persisting rebuilt subscriber artifacts to SQLite (preview/dry-run). Default true. */
  persistSubscriberArtifacts?: boolean;
}): Promise<RelayRenderedDesiredBundle> {
  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const isolatedPair = isIsolatedRelayPair(opts.config);
  const skipExitSubsPipeline = opts.config.adoption?.skipExitSubsPipeline === true || isolatedPair;
  let secrets = await ensureRelaySecretsForRender(opts.config, opts.secrets);
  let exitHasWorkingPanel = false;
  try {
    const panelRow = opts.db
      .query<{ has_panel: number }, [number]>(
        `SELECT CASE WHEN p.operational_status = 'working' AND p.xui_secrets_ciphertext IS NOT NULL AND p.xui_secrets_nonce IS NOT NULL THEN 1 ELSE 0 END AS has_panel
         FROM relay_pairs rp JOIN vpn_profiles p ON p.id = rp.exit_profile_id
         WHERE rp.id = ?`,
      )
      .get(opts.relayPairId);
    exitHasWorkingPanel = panelRow?.has_panel === 1;
  } catch {
    exitHasWorkingPanel = false;
  }
  const pairRow = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!pairRow) throw new Error("relay pair not found");
  const pairIds = {
    pairId: opts.relayPairId,
    entryProfileId: pairRow.entry_profile_id,
    exitProfileId: pairRow.exit_profile_id,
  };
  let renderCtx = opts.config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: pairIds.pairId,
        entryProfileId: pairIds.entryProfileId,
        exitProfileId: pairIds.exitProfileId,
        config: opts.config,
      })
    : undefined;
  if (renderCtx && opts.config.sni443?.enabled) {
    renderCtx = loadSni443IntoRenderContext(opts.db, opts.relayPairId, opts.config, renderCtx);
  }
  const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
    opts.db,
    pairRow.entry_profile_id,
    pairRow.exit_profile_id,
    opts.config,
  );
  const subsRows = listRelaySubscribers(opts.db, opts.relayPairId);
  const sidecarSubs = subsRows.map((s) => ({ token: s.token, disabled: s.disabled === 1 }));
  let exitSubsRemotePaths: string[] | undefined;
  let e2eXrayJson: string | undefined;
  if (dockerE2e) {
    const onHost = opts.onHostFiles?.[e2eXrayPath];
    const forceAdoptedE2eXray = process.env.RELAY_E2E_ADOPTED_FORCE_XRAY === "1";
    const shouldProvisionE2eXray =
      subsRows.length > 0 &&
      (forceAdoptedE2eXray || (!skipExitSubsPipeline && !onHost?.trim()));
    if (shouldProvisionE2eXray) {
      const subs = subsRows.map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const local = await provisionRelayExitLocalPanel({
        config: opts.config,
        secrets,
        subscribers: subs,
      });
      secrets = local.secrets;
      e2eXrayJson = local.xrayJson;
    } else if (onHost !== undefined && onHost.length > 0) {
      e2eXrayJson = onHost;
    }
  }
  let persistedActiveTier: string | null | undefined;
  if (renderCtx && usesXrayTieredBackbone(opts.config) && opts.entryOnHostFiles) {
    const layout = backboneLayout(renderCtx);
    const tier2Plan = resolveTier2TlsPlan(opts.config, renderCtx);
    const ladderTls = isTieredIsolatedPair(opts.config)
      ? backboneTlsLadderOpts(opts.config)
      : {
          tier2Enabled: Boolean(tier2Plan) && (userSuppliedCustomTier2Domain(opts.config) || true),
          freeTlsTiersEnabled: true,
        };
    const ladderOpts: BackboneLadderOpts = ladderTls;
    const ladder =
      effectiveBackboneMode != null
        ? buildBackboneLadderForMode(opts.config, effectiveBackboneMode, ladderOpts)
        : buildDefaultBackboneLadder(opts.config, ladderOpts);
    persistedActiveTier = resolvePersistedHealthyActiveTier(ladder, {
      activeTierFileContent: opts.entryOnHostFiles[layout.activeTierPath],
      stateJson: opts.entryOnHostFiles[backboneStatePath(renderCtx)],
    });
  }
  let entryDesired = {
    ...renderEntryRelayFiles(
      opts.config,
      secrets,
      undefined,
      sidecarSubs,
      renderCtx,
      pairIds,
      effectiveBackboneMode,
      { persistedActiveTier },
    ).files,
  };
  let exitDesired = {
    ...renderExitRelayFiles(
      opts.config,
      secrets,
      { skipVisionSidecar: isolatedPair ? false : exitHasWorkingPanel },
      renderCtx,
      pairIds,
      effectiveBackboneMode,
    ).files,
  };
  if (e2eXrayJson) exitDesired[e2eXrayPath] = e2eXrayJson;
  if (isolatedPair) {
    let exitSubsTreeFiles: Record<string, string> = {};
    if (subsRows.length > 0) {
      exitSubsTreeFiles = await buildExitSubsSftpFiles({
        db: opts.db,
        relayPairId: opts.relayPairId,
        config: opts.config,
        secrets,
        renderCtx,
        onHostFiles: opts.onHostFiles ?? {},
        persistSubscriberArtifacts: opts.persistSubscriberArtifacts,
      });
    }
    const chainRouting = loadChainRoutingForRelayPair(opts.db, opts.relayPairId);
    const sidecarFiles = renderExitSidecarAuthFiles({
      config: opts.config,
      secrets,
      subscribers: sidecarSubs,
      skipVisionSidecar: false,
      ctx: renderCtx,
      entryRouting: chainRouting.entry,
      exitRouting: chainRouting.exit,
    });
    exitDesired = { ...exitDesired, ...sidecarFiles };
    appendCdnFallbackExitFiles(exitDesired, opts.config, secrets, sidecarSubs);
    if (opts.config.relayE2eDockerMode) {
      exitDesired = { ...exitDesired, ...exitSubsTreeFiles };
      exitSubsRemotePaths = Object.keys(exitSubsTreeFiles);
    }
    for (const p of Object.keys(exitDesired)) {
      if (p.startsWith("/root/vpn-subs/users/") && !opts.config.relayE2eDockerMode) {
        delete exitDesired[p];
      }
    }
  } else if (!skipExitSubsPipeline) {
    const exitDeploy = await buildProvisionSubscriberExitFiles({
      db: opts.db,
      relayPairId: opts.relayPairId,
      config: opts.config,
      secrets,
      onHostFiles: opts.onHostFiles ?? {},
      skipVisionSidecar: exitHasWorkingPanel,
      entryProfileId: pairIds.entryProfileId,
      exitProfileId: pairIds.exitProfileId,
      renderCtx,
    });
    secrets = exitDeploy.secrets;
    exitSubsRemotePaths = Object.keys(exitDeploy.files);
    exitDesired = { ...exitDesired, ...exitDeploy.files };
  } else {
    for (const p of Object.keys(exitDesired)) {
      if (p.startsWith("/root/vpn-subs/users/")) delete exitDesired[p];
    }
  }
  return {
    entryDesired,
    exitDesired,
    secrets,
    renderCtx,
    pairIds,
    effectiveBackboneMode,
    exitSubsRemotePaths,
  };
}

export type RelayDesiredState = {
  entryDesired: Record<string, string>;
  exitDesired: Record<string, string>;
  entryActual: Record<string, string>;
  exitActual: Record<string, string>;
  secrets: RelayPairSecrets;
  pathLists: { entry: string[]; exit: string[] };
  backboneActive: "v4" | "v6";
};

function readBackboneActive(exitActual: Record<string, string>): "v4" | "v6" {
  const raw = exitActual["/etc/vpn-relay/backbone.active"]?.trim();
  return raw === "v4" ? "v4" : "v6";
}

/** Backfill render-time secret material (apply, apply-plan, desired-state). */
export async function ensureRelaySecretsForRender(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Promise<RelayPairSecrets> {
  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const skipExitSubsPipeline = config.adoption?.skipExitSubsPipeline === true;
  let next = secrets;
  if (!skipExitSubsPipeline && !config.adoption && !dockerE2e) {
    next = await ensureVisionRealityMaterial(next);
    next = await ensureExitXrayMaterials(next);
    if (usesXrayTieredBackbone(config)) {
      next = await ensureBackboneRealityMaterial(next);
    }
  } else if (dockerE2e && config.sni443?.enabled) {
    next = await ensureVisionRealityMaterial(next);
    next = await ensureExitXrayMaterials(next);
  }
  if (isIsolatedRelayPair(config)) {
    const awg = await ensureAwgServerKeys({
      serverPrivateKeyB64: next.awgServerPrivateKeyB64,
      serverPublicKeyB64: next.awgServerPublicKeyB64,
    });
    next = {
      ...next,
      awgServerPrivateKeyB64: awg.serverPrivateKeyB64,
      awgServerPublicKeyB64: awg.serverPublicKeyB64,
    };
  }
  return next;
}

export async function buildRelayDesiredState(opts: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  sshExec: SshExecFn;
  entryConn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential; timeoutMs?: number };
  exitConn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential; timeoutMs?: number };
  entryTarget?: ProfileSshTarget;
  exitTarget?: ProfileSshTarget;
  /** When set, apply subscriber-specific file patches (never for import/diff noop). */
  subscriberApply?: { mutation?: RelaySubscriberMutation };
}): Promise<RelayDesiredState> {
  const isolatedPair = isIsolatedRelayPair(opts.config);
  const dockerIsolatedSubs = isolatedPair && opts.config.relayE2eDockerMode === true;
  const skipExitSubsPipeline = opts.config.adoption?.skipExitSubsPipeline === true || isolatedPair;
  let secrets = await ensureRelaySecretsForRender(opts.config, opts.secrets);
  const pairRow = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  const pairIds = pairRow
    ? {
        pairId: opts.relayPairId,
        entryProfileId: pairRow.entry_profile_id,
        exitProfileId: pairRow.exit_profile_id,
      }
    : { pairId: opts.relayPairId, entryProfileId: 0, exitProfileId: 0 };
  const renderCtx = opts.config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: pairIds.pairId,
        entryProfileId: pairIds.entryProfileId,
        exitProfileId: pairIds.exitProfileId,
        config: opts.config,
      })
    : undefined;

  const pathLists = renderedRelayRemotePaths(opts.config, secrets, renderCtx, pairIds);

  const subsRows = listRelaySubscribers(opts.db, opts.relayPairId);
  const entryFetchPaths = [...pathLists.entry];
  if (renderCtx && usesXrayTieredBackbone(opts.config)) {
    const layout = backboneLayout(renderCtx);
    entryFetchPaths.push(layout.activeTierPath, backboneStatePath(renderCtx));
  }
  const entryActual = await fetchRemoteFiles(
    opts.sshExec,
    opts.entryConn,
    [...new Set(entryFetchPaths)],
    120_000,
    { sshTarget: opts.entryTarget },
  );
  const exitFetchPaths = [...new Set([...pathLists.exit, ...EXIT_DEPLOY_ACTIVE_PATHS, e2eXrayPath])];
  if (
    renderCtx &&
    isTieredIsolatedPair(opts.config) &&
    !conversionReusesLegacyTier2Vhost(opts.config)
  ) {
    exitFetchPaths.push(backboneLayout(renderCtx).tier2NginxConfPath);
  }
  const exitActual = await fetchRemoteFiles(
    opts.sshExec,
    opts.exitConn,
    [...new Set(exitFetchPaths)],
    120_000,
    { sshTarget: opts.exitTarget },
  );
  const backboneActive = !opts.config.entryAddresses.ipv6 ? "v4" : readBackboneActive(exitActual);

  if ((!skipExitSubsPipeline || dockerIsolatedSubs) && subsRows.length > 0) {
    const prefetch = subsRows.flatMap((s) => {
      const base = `/root/vpn-subs/users/${s.token}`;
      return [
        `${base}/amneziawg.conf`,
        `${base}/xray.json`,
        `${base}/sing-box.json`,
        `${base}/singbox.json`,
        `${base}/meta.json`,
        `${base}/sub.txt`,
        `${base}/links.txt`,
        `${base}/clash.yaml`,
      ];
    });
    prefetch.push("/root/vpn-subs/subs-users.json");
    const need = [...new Set(prefetch)].filter((p) => exitActual[p] === undefined);
    if (need.length > 0) {
      Object.assign(
        exitActual,
        await fetchRemoteFiles(opts.sshExec, opts.exitConn, need, 120_000, { sshTarget: opts.exitTarget }),
      );
    }
  }

  const rendered = await buildRelayRenderedDesiredFiles({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config: opts.config,
    secrets,
    onHostFiles: exitActual,
    entryOnHostFiles: entryActual,
  });
  secrets = rendered.secrets;
  let entryDesired = rendered.entryDesired;
  let exitDesired = rendered.exitDesired;

  const missingEntryDesiredOnHost = Object.keys(entryDesired).filter((p) => entryActual[p] === undefined);
  if (missingEntryDesiredOnHost.length > 0) {
    Object.assign(
      entryActual,
      await fetchRemoteFiles(opts.sshExec, opts.entryConn, missingEntryDesiredOnHost, 120_000, {
        sshTarget: opts.entryTarget,
      }),
    );
  }
  const missingExitDesiredOnHost = Object.keys(exitDesired).filter((p) => exitActual[p] === undefined);
  if (missingExitDesiredOnHost.length > 0) {
    Object.assign(
      exitActual,
      await fetchRemoteFiles(opts.sshExec, opts.exitConn, missingExitDesiredOnHost, 120_000, {
        sshTarget: opts.exitTarget,
      }),
    );
  }

  if (rendered.exitSubsRemotePaths?.length) {
    const missingOnHost = rendered.exitSubsRemotePaths.filter((p) => exitActual[p] === undefined);
    if (missingOnHost.length > 0) {
      Object.assign(
        exitActual,
        await fetchRemoteFiles(opts.sshExec, opts.exitConn, missingOnHost, 120_000, {
          sshTarget: opts.exitTarget,
        }),
      );
    }
  }

  if (opts.subscriberApply && !isolatedPair) {
    const sidecarPaths = (opts.config.adoption?.sidecarAdoptions ?? [])
      .map((a) => a.hostConfigPath)
      .filter((p): p is string => Boolean(p?.trim()));
    const prefetch = [
      ...sidecarPaths,
      "/root/vpn-subs/subs-users.json",
    ].filter((p) => exitActual[p] === undefined);
    if (prefetch.length > 0) {
      Object.assign(
        exitActual,
        await fetchRemoteFiles(opts.sshExec, opts.exitConn, prefetch, 120_000, { sshTarget: opts.exitTarget }),
      );
    }
    const adopted = buildAdoptedSubscriberApplyPatches({
      db: opts.db,
      relayPairId: opts.relayPairId,
      config: opts.config,
      secrets,
      onHostFiles: exitActual,
      mutation: opts.subscriberApply.mutation,
    });
    secrets = adopted.secrets;
    Object.assign(entryDesired, adopted.entry);
    Object.assign(exitDesired, adopted.exit);
  } else if ((skipExitSubsPipeline || isolatedPair) && !opts.config.relayE2eDockerMode) {
    for (const p of Object.keys(exitDesired)) {
      if (p.startsWith("/root/vpn-subs/users/")) delete exitDesired[p];
    }
  }

  return {
    entryDesired,
    exitDesired,
    entryActual,
    exitActual,
    secrets,
    pathLists,
    backboneActive,
  };
}