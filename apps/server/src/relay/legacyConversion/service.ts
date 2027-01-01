import type { Database } from "bun:sqlite";
import { activeCdnFallback } from "../cdnFallback/schema";
import { ensureCdnFallbackSecrets } from "../cdnFallback/secrets";
import { writeRelayPairConfigOnly } from "../cdnFallback/routePersist";
import {
  listRelaySubscriberDetailRows,
  RELAY_SUBSCRIBER_CLASH_FIELD,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  RELAY_SUBSCRIBER_SINGBOX_FIELD,
  RELAY_SUBSCRIBER_XRAY_FIELD,
  RELAY_SUBSCRIBER_AMNEZIA_FIELD,
  restoreRelaySubscriberArtifactsFromSnapshot,
  type RelaySubscriberDetailRow,
} from "../../db/relaySubscriberSecrets";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relaySecretsCrypto";
import { buildExitRelayApplyPhases } from "../applyPhases";
import {
  entryRestartUnitsForChangedPaths,
  exitRestartUnitsForChangedPaths,
  relayBackupPathsForSide,
} from "../relayApplyPaths";
import { buildRelayRenderedDesiredFiles } from "../relayDesiredState";
import { buildRelayRollbackScript } from "../relayRollback";
import { needsSidecarCertPin, renderSidecarCertPinScript } from "../sidecarCertPin";
import {
  renderIsolatedBackboneTlsProvisionScript,
} from "../xrayTieredBackbone/isolatedBackboneTls";
import { resolveTier2TlsPlan } from "../xrayTieredBackbone/tier2Domain";
import {
  allocatePortsForPair,
  planPortsForPair,
  releasePortsForPair,
} from "../portAllocator";
import { applyRelayPairCore, type SftpUploadFn } from "../relayApply";
import { refreshRelaySubscriberArtifactsInDb } from "../relaySubscriberSync";
import { relayPairConfigSchema, type RelayPairConfig } from "../types";
import { usesXrayTieredBackbone } from "../xrayTieredBackbone/transport";
import { resolvePairEffectiveBackboneMode } from "../resolvePairBackboneMode";
import { busyKeysForProfileDuringConversion } from "./busyPorts";
import {
  assertConversionState,
  mergeConfigAfterStageApply,
  promotePendingAllocationOnSwitch,
  withIsolatedAllocationForApply,
} from "./conversionConfig";
import {
  cleanupSoakSatisfied,
  conversionBlocksStandardApply,
  isLegacyTieredPairForConversion,
} from "./helpers";
import { legacyConversionSchema, type LegacyConversion } from "./schema";
import {
  applyLegacyTier2PortPins,
  conversionReusesLegacyTier2Vhost,
  conversionStageScriptsTouchNginx,
  exitApplyPlanTouchesNginx,
  persistLegacyTier2PortPinsInDb,
} from "./tier2Reuse";
import {
  assertScopedCleanupUnitsSafe,
  LEGACY_CONVERSION_ENTRY_UNITS,
  LEGACY_CONVERSION_EXIT_UNITS,
  renderReenableLegacyUnitsShell,
  renderScopedLegacyCleanupShell,
  renderStopIsolatedConversionStackShell,
} from "./scopedCleanup";
import { backboneNamespace, pairNamespace } from "../isolation";
import type { SshExecFn } from "../../vpn/sshExec";
import { parseSsListeningPorts } from "../portProbe";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import { renderExitPortProbeScript } from "../relayPairPortsPreApply";
import { resolveIsolatedPaths } from "../isolation";
import { isTieredIsolatedPair } from "../isolatedRelay";
import {
  deriveLegacyReuseBackboneTlsOnExit,
  parseLegacyTier2VhostOnExitForDryRun,
} from "./legacyTier2VhostParse";
import {
  assertLegacyExitBackupOnHost,
  fetchLegacyExitXrayJson,
  finalizeTier2HandoverBackupOnHost,
  legacyExitJsonHasTier2Inbound,
  parseTier2XhttpPathFromExitXrayJson,
  probe12083OwnerOnExit,
  recordTier2NginxBaselineOnExit,
  releaseIsolatedAndRestoreLegacyTier2OnExitHost,
  resolveLegacyExitXrayConfigOnHost,
  restartLegacyExitXrayOnHost,
  stripLegacyTier2OnExitHost,
  verifyTier2NginxBaselineOnExit,
  type Tier2HandoverHostContext,
  type Tier2NginxProbeBaseline,
} from "./tier2PortHandover";
import {
  deadLegacyListenerPortsAfterSwitch,
  diffSubscriptionLinkLines,
  type SubscriptionLinkDiff,
} from "./subscriptionLinkDiff";
import { TIER2_XHTTP_INTERNAL_PORT } from "../xrayTieredBackbone/constants";
import { loadChainRoutingForRelayPair } from "../chainRoutingCompile";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";

async function patchLegacyConversion(
  db: Database,
  pairId: number,
  patch: Partial<LegacyConversion>,
): Promise<RelayPairConfig> {
  const row = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(pairId);
  if (!row) throw new Error("relay pair not found");
  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  if (!config.legacyConversion) throw new Error("conversion not active");
  const next: RelayPairConfig = {
    ...config,
    legacyConversion: { ...config.legacyConversion, ...patch },
  };
  await writeRelayPairConfigOnly(db, pairId, next);
  return next;
}

function buildTier2HandoverHostContext(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec: SshExecFn;
  resolvedConfigPath?: string;
}): Tier2HandoverHostContext {
  const bbNs = backboneNamespace({
    pairId: opts.row.id,
    entryProfileId: opts.row.entry_profile_id,
    exitProfileId: opts.row.exit_profile_id,
    shareBackbone: true,
  });
  return {
    db: opts.db,
    masterKey: opts.masterKey,
    exitProfileId: opts.row.exit_profile_id,
    pairId: opts.row.id,
    sshExec: opts.sshExec,
    isolatedExitUnits: [`vpn-backbone-xray-exit-${bbNs}.service`],
    resolvedConfigPath: opts.resolvedConfigPath,
  };
}

export type ConversionRow = {
  id: number;
  entry_profile_id: number;
  exit_profile_id: number;
  config_json: string;
  secrets_ciphertext: Uint8Array;
  secrets_nonce: Uint8Array;
  last_apply_at: string | null;
};

function parseRowConfig(row: ConversionRow): RelayPairConfig {
  return relayPairConfigSchema.parse(JSON.parse(row.config_json) as RelayPairConfig);
}

function cdnFallbackAllocateEnabled(config: RelayPairConfig): boolean {
  const cf = activeCdnFallback(config);
  return Boolean(cf && !cf.xrayCdnListenPort);
}

function allocationInput(
  db: Database,
  row: ConversionRow,
  config: RelayPairConfig,
  externallyBusy?: { entry?: Set<string>; exit?: Set<string> },
) {
  const mode = resolvePairEffectiveBackboneMode(db, row.entry_profile_id, row.exit_profile_id, config);
  return {
    pairId: row.id,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    shareBackbone: true,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
    cdnFallbackEnabled: cdnFallbackAllocateEnabled(config),
    effectiveBackboneMode: mode,
    externallyBusy,
  };
}

async function probeBusyPorts(
  db: Database,
  masterKey: Uint8Array,
  row: ConversionRow,
  sshExec?: SshExecFn,
): Promise<{ entry: Set<string>; exit: Set<string> }> {
  const entryBase = busyKeysForProfileDuringConversion(db, row.entry_profile_id, "entry");
  const exitBase = busyKeysForProfileDuringConversion(db, row.exit_profile_id, "exit");
  if (!sshExec) {
    return { entry: entryBase, exit: exitBase };
  }
  const loadProfile = (id: number) =>
    db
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
      .get(id)!;

  const probeSide = async (profileId: number, side: "entry" | "exit", base: Set<string>) => {
    const p = loadProfile(profileId);
    const cred = await decryptSshCredential(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
    const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
    const target = buildProfileSshTarget(
      endpoint,
      { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
      { timeoutMs: 120_000 },
    );
    const bbNs = backboneNamespace({
      pairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: true,
    });
    const paths = resolveIsolatedPaths(row.id, side, bbNs);
    const script =
      side === "exit" ? renderExitPortProbeScript(paths, false) : "set -euo pipefail\nss -H -tulnp 2>/dev/null || ss -H -tuln 2>/dev/null || true\n";
    const res = await execSshWithMgmtTunnelFallback(sshExec, target, { remoteScript: script, timeoutMs: 120_000 });
    const stdout = res.stdout ?? "";
    const fromSs = parseSsListeningPorts(stdout);
    return new Set([...base, ...fromSs]);
  };

  const [entry, exit] = await Promise.all([
    probeSide(row.entry_profile_id, "entry", entryBase),
    probeSide(row.exit_profile_id, "exit", exitBase),
  ]);
  return { entry, exit };
}

function plannedConfig(
  config: RelayPairConfig,
  allocated: ReturnType<typeof planPortsForPair>,
  previewCommitted: boolean,
): RelayPairConfig {
  const pinned = applyLegacyTier2PortPins(allocated);
  if (!previewCommitted) {
    return {
      ...config,
      shareBackbone: true,
      legacyConversion: {
        state: "committed",
        reuseLegacyTier2Vhost: true,
        committedAt: new Date().toISOString(),
        pendingAllocatedPorts: pinned,
        legacySnapshot: structuredClone(config) as Record<string, unknown>,
      },
    };
  }
  return withIsolatedAllocationForApply({
    ...config,
    shareBackbone: true,
    legacyConversion: config.legacyConversion,
  });
}

export async function buildConversionDryRun(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec?: SshExecFn;
}) {
  const config = parseRowConfig(opts.row);
  if (!isLegacyTieredPairForConversion(config, opts.row.last_apply_at)) {
    throw new Error("pair is not a legacy tiered relay eligible for conversion");
  }
  if (conversionBlocksStandardApply(config) || config.allocatedPorts) {
    throw new Error("conversion already in progress or pair is already isolated");
  }

  const busy = await probeBusyPorts(opts.db, opts.masterKey, opts.row, opts.sshExec);
  const allocInput = allocationInput(opts.db, opts.row, config, busy);
  let allocated = planPortsForPair(opts.db, allocInput);
  allocated = applyLegacyTier2PortPins(allocated);
  const nextConfig = plannedConfig(config, allocated, false);
  const renderConfig = withIsolatedAllocationForApply(nextConfig);

  let secrets = await decryptRelaySecrets(opts.masterKey, opts.row.secrets_ciphertext, opts.row.secrets_nonce);
  secrets = ensureCdnFallbackSecrets(secrets).secrets;
  const rendered = await buildRelayRenderedDesiredFiles({
    db: opts.db,
    relayPairId: opts.row.id,
    config: renderConfig,
    secrets,
  });
  secrets = rendered.secrets;
  const { entryDesired: entryFiles, exitDesired: exitFiles, renderCtx, pairIds } = rendered;
  const exitBackupPaths = relayBackupPathsForSide("exit", renderConfig, secrets, renderCtx, pairIds);

  const exitPhases = buildExitRelayApplyPhases({
    backupStamp: "dry-run",
    backupPaths: exitBackupPaths,
    config: renderConfig,
    renderCtx,
    conversionParallelStage: true,
    xrayTieredBackbone: usesXrayTieredBackbone(renderConfig),
    changedPaths: new Set(Object.keys(exitFiles)),
    desiredPaths: new Set(Object.keys(exitFiles)),
  });
  const exitPhaseScripts = exitPhases.map((p) => p.script);
  const exitChangedPaths = new Set(Object.keys(exitFiles));
  const stageAuxScripts: string[] = [...exitPhaseScripts];
  const tier2Plan = resolveTier2TlsPlan(renderConfig, renderCtx);
  if (tier2Plan) {
    stageAuxScripts.push(
      renderIsolatedBackboneTlsProvisionScript(tier2Plan, renderConfig, renderCtx, {
        effectiveBackboneMode: rendered.effectiveBackboneMode ?? "censored",
      }),
    );
  }
  if (needsSidecarCertPin(renderConfig)) {
    stageAuxScripts.push(renderSidecarCertPinScript(renderConfig, renderCtx, secrets));
  }
  stageAuxScripts.push(
    buildRelayRollbackScript("dry-run", "exit", renderConfig, secrets, {
      changedPaths: exitChangedPaths,
      xrayTieredBackbone: usesXrayTieredBackbone(renderConfig),
      renderCtx,
      conversionParallelStage: true,
    }),
  );

  const exitNginxPaths = [
    ...Object.keys(exitFiles),
    ...exitBackupPaths,
  ].filter((p) => p.includes("nginx") && p.endsWith(".conf"));
  const nginxTouched =
    exitApplyPlanTouchesNginx(Object.keys(exitFiles)) ||
    conversionStageScriptsTouchNginx(stageAuxScripts) ||
    exitNginxPaths.length > 0;

  const entryChangedPaths = new Set(Object.keys(entryFiles));
  const unitsToStart = {
    entry: entryRestartUnitsForChangedPaths(entryChangedPaths, renderCtx).sort(),
    exit: exitRestartUnitsForChangedPaths(exitChangedPaths, {
      xrayTieredBackbone: usesXrayTieredBackbone(renderConfig),
      renderCtx,
      config: renderConfig,
    }).sort(),
  };

  let tier2VhostParse: Awaited<ReturnType<typeof parseLegacyTier2VhostOnExitForDryRun>> | null = null;
  if (opts.sshExec) {
    tier2VhostParse = await parseLegacyTier2VhostOnExitForDryRun({
      db: opts.db,
      masterKey: opts.masterKey,
      exitProfileId: opts.row.exit_profile_id,
      sshExec: opts.sshExec,
    });
  }

  const subs = listRelaySubscriberDetailRows(opts.db, opts.row.id);
  const entryRouting = loadChainRoutingForRelayPair(opts.db, opts.row.id).entry;
  const subscriptionLinks: { subscriberId: number; links: string[] }[] = [];
  const subscriptionLinkDiffs: SubscriptionLinkDiff[] = [];
  const subscriptionPreviewConfig: RelayPairConfig = {
    ...renderConfig,
    allocatedPorts: allocated,
    legacyConversion: {
      ...nextConfig.legacyConversion!,
      state: "switched",
    },
  };
  for (const sub of subs) {
    const beforeStored = sub[RELAY_SUBSCRIBER_LINKS_FIELD];
    const beforeLines =
      typeof beforeStored === "string"
        ? beforeStored
            .split("\n")
            .filter(Boolean)
            .map((l) => Buffer.from(l, "base64").toString("utf8"))
        : [];
    const built = enrichRelaySubscriberArtifacts(
      subscriptionPreviewConfig,
      secrets,
      { displayName: sub.display_name, token: sub.token },
      buildRelaySubscriberArtifacts(subscriptionPreviewConfig, secrets, {
        displayName: sub.display_name,
        token: sub.token,
        entryRouting,
      }),
    );
    const lines = built.linksB64Lines
      .split("\n")
      .filter(Boolean)
      .map((l) => Buffer.from(l, "base64").toString("utf8"));
    subscriptionLinks.push({ subscriberId: sub.id, links: lines });
    subscriptionLinkDiffs.push({
      subscriberId: sub.id,
      ...diffSubscriptionLinkLines(beforeLines, lines),
    });
  }

  const hy2Sniff =
    Object.values(exitFiles).some((body) => body.includes('"action": "sniff"') || body.includes("action: sniff")) ||
    Object.values(entryFiles).some((body) => body.includes('"action": "sniff"'));

  return {
    allocatedPorts: allocated,
    reuseLegacyTier2Vhost: true,
    busyPorts: { entry: [...busy.entry].sort(), exit: [...busy.exit].sort() },
    paths: {
      entryWouldWrite: Object.keys(entryFiles).sort(),
      exitWouldWrite: Object.keys(exitFiles).sort(),
    },
    exitNginxWouldChange: nginxTouched,
    unitsToStart,
    legacyUnitsPreserved: {
      entry: [...LEGACY_CONVERSION_ENTRY_UNITS],
      exit: [...LEGACY_CONVERSION_EXIT_UNITS],
    },
    hy2SniffOnIsolatedSidecars: hy2Sniff,
    subscriptionLinks,
    subscriptionLinkDiffs,
    deadLegacyListenerPorts: subscriptionLinkDiffs.length
      ? deadLegacyListenerPortsAfterSwitch(
          subscriptionLinkDiffs[0]!.before,
          subscriptionLinkDiffs[0]!.after,
        )
      : [],
    tier2VhostParse,
    cdnPreserved: {
      serviceName: activeCdnFallback(config)?.serviceName ?? null,
      port: activeCdnFallback(config)?.xrayCdnListenPort ?? null,
      path: activeCdnFallback(config)?.cdnPath ?? null,
      skipNginxOrigin: activeCdnFallback(config)?.skipNginxOrigin ?? null,
    },
  };
}

export async function commitConversion(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec?: SshExecFn;
}): Promise<RelayPairConfig> {
  const config = parseRowConfig(opts.row);
  if (!isLegacyTieredPairForConversion(config, opts.row.last_apply_at)) {
    throw new Error("pair is not a legacy tiered relay eligible for conversion");
  }
  if (config.legacyConversion || config.allocatedPorts) {
    throw new Error("conversion already committed");
  }

  const busy = await probeBusyPorts(opts.db, opts.masterKey, opts.row, opts.sshExec);
  const allocInput = allocationInput(opts.db, opts.row, config, busy);
  let allocated = allocatePortsForPair(opts.db, allocInput);
  allocated = applyLegacyTier2PortPins(allocated);
  persistLegacyTier2PortPinsInDb(
    opts.db,
    opts.row.id,
    opts.row.entry_profile_id,
    opts.row.exit_profile_id,
  );

  let next: RelayPairConfig = {
    ...config,
    shareBackbone: true,
    legacyConversion: legacyConversionSchema.parse({
      state: "committed",
      reuseLegacyTier2Vhost: true,
      committedAt: new Date().toISOString(),
      pendingAllocatedPorts: allocated,
      legacySnapshot: structuredClone(config) as Record<string, unknown>,
    }),
  };

  if (opts.sshExec) {
    next = await deriveLegacyReuseBackboneTlsOnExit({
      db: opts.db,
      masterKey: opts.masterKey,
      exitProfileId: opts.row.exit_profile_id,
      config: next,
      sshExec: opts.sshExec,
    });
  }

  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
  return next;
}

export async function stageConversionApply(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec: SshExecFn;
  sftpUpload?: SftpUploadFn;
}): Promise<{ backupStamp: string | null }> {
  let config = parseRowConfig(opts.row);
  assertConversionState(config, ["committed"], "stage apply");
  if (conversionReusesLegacyTier2Vhost(config) && !config.backboneTls?.available) {
    config = await deriveLegacyReuseBackboneTlsOnExit({
      db: opts.db,
      masterKey: opts.masterKey,
      exitProfileId: opts.row.exit_profile_id,
      config,
      sshExec: opts.sshExec,
    });
    await writeRelayPairConfigOnly(opts.db, opts.row.id, config);
  }
  const result = await applyRelayPairCore({
    db: opts.db,
    masterKey: opts.masterKey,
    relayPairId: opts.row.id,
    sshExec: opts.sshExec,
    conversionParallelStage: true,
    force: true,
    sftpUpload: opts.sftpUpload,
  });
  const stagedAt = new Date().toISOString();
  const freshRow = opts.db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(opts.row.id);
  if (!freshRow) throw new Error("relay pair not found after stage apply");
  const freshConfig = parseRowConfig({ ...opts.row, config_json: freshRow.config_json });
  const next = mergeConfigAfterStageApply(freshConfig, {
    stagedAt,
    stageBackupStamp: result.backupStamp ?? config.legacyConversion?.stageBackupStamp,
  });
  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
  return { backupStamp: result.backupStamp };
}

type SubscriberArtifactSnapshot = NonNullable<LegacyConversion["subscriberSnapshots"]>[string];

function snapshotSubscriberArtifactsForConversion(sub: RelaySubscriberDetailRow): SubscriberArtifactSnapshot {
  const links = sub[RELAY_SUBSCRIBER_LINKS_FIELD];
  const xray = sub[RELAY_SUBSCRIBER_XRAY_FIELD];
  const singbox = sub[RELAY_SUBSCRIBER_SINGBOX_FIELD];
  if (typeof links !== "string") {
    throw new Error(`subscription switch blocked: subscriber ${sub.id} has no stored link lines`);
  }
  if (typeof xray !== "string" || typeof singbox !== "string") {
    throw new Error(`subscription switch blocked: subscriber ${sub.id} stored json artifacts are unavailable`);
  }
  return {
    linksB64Lines: links,
    xrayJson: xray,
    singboxJson: singbox,
    clashJson: sub[RELAY_SUBSCRIBER_CLASH_FIELD],
    amneziawgConfig: sub[RELAY_SUBSCRIBER_AMNEZIA_FIELD] ?? null,
  };
}

export async function switchConversionSubscription(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec?: SshExecFn;
  sftpUpload?: SftpUploadFn;
}): Promise<void> {
  const config = parseRowConfig(opts.row);
  assertConversionState(config, ["staged"], "subscription switch");
  if (!config.legacyConversion?.stagedAt) {
    throw new Error("stage apply must complete before subscription switch");
  }
  const reuseTier2 = conversionReusesLegacyTier2Vhost(config);
  if (reuseTier2 && !opts.sshExec) {
    throw new Error("subscription switch requires SSH for legacy tier2 port handover");
  }
  const { config: promoted, allocated } = promotePendingAllocationOnSwitch(config);
  if (!allocated?.entry || !allocated?.exit) {
    throw new Error("pair has no isolated allocation");
  }
  const secrets = await decryptRelaySecrets(opts.masterKey, opts.row.secrets_ciphertext, opts.row.secrets_nonce);
  const subs = listRelaySubscriberDetailRows(opts.db, opts.row.id);
  const snapshots: NonNullable<RelayPairConfig["legacyConversion"]>["subscriberSnapshots"] = {
    ...(config.legacyConversion.subscriberSnapshots ?? {}),
  };
  const switchedAt = new Date().toISOString();
  const applyConfig: RelayPairConfig = { ...promoted, allocatedPorts: allocated };
  const switchRenderConfig: RelayPairConfig = {
    ...applyConfig,
    legacyConversion: {
      ...promoted.legacyConversion!,
      state: "switched",
    },
  };
  const next: RelayPairConfig = {
    ...promoted,
    allocatedPorts: allocated,
    legacyConversion: {
      ...promoted.legacyConversion!,
      switchedAt,
      subscriberSnapshots: snapshots,
      pendingAllocatedPorts: undefined,
    },
  };

  const rollbackHostTier2Handover = async (handoverCtx: Tier2HandoverHostContext) => {
    await releaseIsolatedAndRestoreLegacyTier2OnExitHost(handoverCtx);
    await patchLegacyConversion(opts.db, opts.row.id, {
      tier2Handover: undefined,
      tier2NginxProbeBaseline: undefined,
    });
  };

  if (reuseTier2 && opts.sshExec) {
    let convConfig = config;
    let resolvedPath = convConfig.legacyConversion?.resolvedLegacyExitXrayConfig;
  const handoverCtx = buildTier2HandoverHostContext({
      db: opts.db,
      masterKey: opts.masterKey,
      row: opts.row,
      sshExec: opts.sshExec,
      resolvedConfigPath: resolvedPath,
    });
    if (!resolvedPath) {
      resolvedPath = await resolveLegacyExitXrayConfigOnHost(handoverCtx);
      convConfig = await patchLegacyConversion(opts.db, opts.row.id, {
        resolvedLegacyExitXrayConfig: resolvedPath,
      });
      handoverCtx.resolvedConfigPath = resolvedPath;
    }
    const handoverPhase = convConfig.legacyConversion?.tier2Handover;
    let owner = await probe12083OwnerOnExit(handoverCtx);
  const tier2Name =
      switchRenderConfig.backboneTls?.domain ??
      switchRenderConfig.exitAddresses?.tlsName ??
      "localhost";
    let nginxBaseline: Tier2NginxProbeBaseline | undefined =
      convConfig.legacyConversion?.tier2NginxProbeBaseline;

    const verifyNginxBaseline = async () => {
      if (!nginxBaseline) {
        const fresh = parseRowConfig(
          opts.db
            .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
            .get(opts.row.id)!,
        );
        nginxBaseline = fresh.legacyConversion?.tier2NginxProbeBaseline;
      }
      if (!nginxBaseline) {
        throw new Error("tier2 nginx baseline missing; cannot verify end-to-end tier2 after switch");
      }
      await verifyTier2NginxBaselineOnExit(handoverCtx, tier2Name, nginxBaseline);
    };

    if (owner === "unknown") {
      throw new Error(
        `tier2 internal port ${TIER2_XHTTP_INTERNAL_PORT} listener has no pid (owner=unknown)`,
      );
    }

    const resumeStrippedWithLegacyOwner = async () => {
      const liveJson = await fetchLegacyExitXrayJson({ ...handoverCtx, resolvedConfigPath: resolvedPath });
      if (legacyExitJsonHasTier2Inbound(liveJson)) {
        await stripLegacyTier2OnExitHost({ ...handoverCtx, resolvedConfigPath: resolvedPath });
      } else {
        await restartLegacyExitXrayOnHost(handoverCtx);
      }
      owner = await probe12083OwnerOnExit(handoverCtx);
    };

    if (handoverPhase === "isolated_applied" && owner === "isolated") {
      await verifyNginxBaseline();
    } else if (handoverPhase === "isolated_applied" && owner !== "isolated") {
      await patchLegacyConversion(opts.db, opts.row.id, { tier2Handover: "stripped" });
      convConfig = { ...convConfig, legacyConversion: { ...convConfig.legacyConversion!, tier2Handover: "stripped" } };
      if (owner === "legacy") {
        await resumeStrippedWithLegacyOwner();
      }
    } else {
      if (owner === "foreign") {
        throw new Error(
          `tier2 internal port ${TIER2_XHTTP_INTERNAL_PORT} held by unexpected process (owner=foreign)`,
        );
      }
      if (!handoverPhase && owner === "free") {
        throw new Error(
          `tier2 internal port ${TIER2_XHTTP_INTERNAL_PORT} is free before handover strip; legacy tier2 is not listening and cannot be backed up for rollback`,
        );
      }
      if (handoverPhase === "stripped" && owner === "legacy") {
        await resumeStrippedWithLegacyOwner();
      } else if (!handoverPhase && owner === "legacy") {
        const liveJson = await fetchLegacyExitXrayJson({ ...handoverCtx, resolvedConfigPath: resolvedPath });
        const tier2Path = parseTier2XhttpPathFromExitXrayJson(liveJson);
        const recorded = await recordTier2NginxBaselineOnExit(handoverCtx, tier2Name, tier2Path);
        nginxBaseline = recorded;
        await patchLegacyConversion(opts.db, opts.row.id, {
          tier2Handover: "stripped",
          tier2NginxProbeBaseline: recorded,
        });
        try {
          await stripLegacyTier2OnExitHost({ ...handoverCtx, resolvedConfigPath: resolvedPath });
        } catch (stripErr) {
          await patchLegacyConversion(opts.db, opts.row.id, {
            tier2Handover: undefined,
            tier2NginxProbeBaseline: undefined,
          });
          throw stripErr;
        }
        owner = await probe12083OwnerOnExit(handoverCtx);
      } else if (handoverPhase === "stripped" && owner !== "legacy" && owner !== "free") {
        throw new Error(
          `tier2 handover resume expected free or legacy on :${TIER2_XHTTP_INTERNAL_PORT} (owner=${owner})`,
        );
      }
      if (owner === "legacy") {
        throw new Error("legacy exit still owns tier2 internal port after strip (or resume strip)");
      }
      try {
        const needsApply = handoverPhase !== "isolated_applied" || owner !== "isolated";
        if (needsApply) {
          await patchLegacyConversion(opts.db, opts.row.id, { tier2Handover: "isolated_applied" });
          await applyRelayPairCore({
            db: opts.db,
            masterKey: opts.masterKey,
            relayPairId: opts.row.id,
            sshExec: opts.sshExec,
            conversionSubscriptionSwitch: true,
            conversionSwitchRenderConfig: switchRenderConfig,
            force: true,
            sftpUpload: opts.sftpUpload,
          });
        }
        owner = await probe12083OwnerOnExit(handoverCtx);
        if (owner !== "isolated") {
          throw new Error(
            `isolated exit must own tier2 internal port ${TIER2_XHTTP_INTERNAL_PORT} after switch apply (owner=${owner})`,
          );
        }
        await verifyNginxBaseline();
      } catch (err) {
        try {
          await rollbackHostTier2Handover({ ...handoverCtx, resolvedConfigPath: resolvedPath });
        } catch (rollbackErr) {
          throw new Error(
            `subscription switch host apply failed and legacy tier2 rollback also failed: ${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr}`,
            { cause: err },
          );
        }
        throw err;
      }
    }
  } else if (opts.sshExec) {
    await applyRelayPairCore({
      db: opts.db,
      masterKey: opts.masterKey,
      relayPairId: opts.row.id,
      sshExec: opts.sshExec,
      conversionSubscriptionSwitch: true,
      conversionSwitchRenderConfig: switchRenderConfig,
      force: true,
    });
  }

  const tx = opts.db.transaction(() => {
    for (const sub of subs) {
      snapshots[String(sub.id)] = snapshotSubscriberArtifactsForConversion(sub);
      refreshRelaySubscriberArtifactsInDb({
        db: opts.db,
        relayPairId: opts.row.id,
        subId: sub.id,
        config: next,
        secrets,
      });
    }
    opts.db
      .query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(next), opts.row.id);
  });
  tx();
}

export async function runConversionCleanup(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec: SshExecFn;
  force?: boolean;
}): Promise<void> {
  const config = parseRowConfig(opts.row);
  assertConversionState(config, ["switched"], "legacy cleanup");
  if (!cleanupSoakSatisfied(config.legacyConversion.switchedAt, opts.force === true)) {
    throw new Error(`legacy cleanup blocked: minimum ${24}h soak after subscription switch (use force=true to override)`);
  }
  assertScopedCleanupUnitsSafe(LEGACY_CONVERSION_ENTRY_UNITS);
  assertScopedCleanupUnitsSafe(LEGACY_CONVERSION_EXIT_UNITS);

  const loadAndRun = async (profileId: number, side: "entry" | "exit") => {
    const p = opts.db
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
      .get(profileId)!;
    const cred = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
    const endpoint = await resolveProfileSshEndpoint(opts.db, profileId, { host: p.host, port: p.ssh_port });
    const target = buildProfileSshTarget(
      endpoint,
      { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
      { timeoutMs: 120_000 },
    );
    await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: renderScopedLegacyCleanupShell(side),
      timeoutMs: 120_000,
    });
  };

  await loadAndRun(opts.row.entry_profile_id, "entry");
  await loadAndRun(opts.row.exit_profile_id, "exit");

  const cleanedAt = new Date().toISOString();
  const next: RelayPairConfig = {
    ...config,
    legacyConversion: {
      ...config.legacyConversion!,
      state: "done",
      cleanedAt,
    },
  };
  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
}

export async function rollbackConversion(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec?: SshExecFn;
}): Promise<void> {
  const config = parseRowConfig(opts.row);
  const conv = config.legacyConversion;
  if (!conv?.state) {
    throw new Error("no conversion in progress");
  }

  const handoverRestoreFirst =
    opts.sshExec &&
    conversionReusesLegacyTier2Vhost(config) &&
    (conv.state === "switched" || conv.state === "done");

  if (handoverRestoreFirst) {
    const handoverCtx = buildTier2HandoverHostContext({
      db: opts.db,
      masterKey: opts.masterKey,
      row: opts.row,
      sshExec: opts.sshExec!,
      resolvedConfigPath: conv.resolvedLegacyExitXrayConfig,
    });
    await assertLegacyExitBackupOnHost(handoverCtx);
    await releaseIsolatedAndRestoreLegacyTier2OnExitHost(handoverCtx);
  }

  if (
    opts.sshExec &&
    (conv.state === "staged" || conv.state === "switched" || conv.state === "done")
  ) {
    const bbNs = backboneNamespace({
      pairId: opts.row.id,
      entryProfileId: opts.row.entry_profile_id,
      exitProfileId: opts.row.exit_profile_id,
      shareBackbone: true,
    });
    const pairNs = pairNamespace(opts.row.id);
    const script = renderStopIsolatedConversionStackShell(bbNs, pairNs);
    for (const profileId of [opts.row.entry_profile_id, opts.row.exit_profile_id]) {
      const p = opts.db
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
        .get(profileId)!;
      const cred = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
      const endpoint = await resolveProfileSshEndpoint(opts.db, profileId, { host: p.host, port: p.ssh_port });
      const target = buildProfileSshTarget(
        endpoint,
        { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
        { timeoutMs: 120_000 },
      );
      await execSshWithMgmtTunnelFallback(opts.sshExec, target, { remoteScript: script, timeoutMs: 120_000 });
    }
  }

  if (conv.state === "done" && opts.sshExec) {
    for (const [profileId, side] of [
      [opts.row.entry_profile_id, "entry"],
      [opts.row.exit_profile_id, "exit"],
    ] as const) {
      const p = opts.db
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
        .get(profileId)!;
      const cred = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
      const endpoint = await resolveProfileSshEndpoint(opts.db, profileId, { host: p.host, port: p.ssh_port });
      const target = buildProfileSshTarget(
        endpoint,
        { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
        { timeoutMs: 120_000 },
      );
      await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
        remoteScript: renderReenableLegacyUnitsShell(side),
        timeoutMs: 120_000,
      });
    }
  }

  if (conv.state === "switched" || conv.state === "done") {
    const subs = listRelaySubscriberDetailRows(opts.db, opts.row.id);
    const snapshots = conv.subscriberSnapshots;
    for (const sub of subs) {
      const snap = snapshots?.[String(sub.id)];
      if (!snap) {
        throw new Error(
          `rollback blocked: subscriber ${sub.id} was added after subscription switch (no artifact snapshot)`,
        );
      }
      restoreRelaySubscriberArtifactsFromSnapshot(opts.db, sub.id, snap);
    }
  }

  releasePortsForPair(opts.db, opts.row.id, {
    releaseSharedBackboneIfUnused: true,
    entryProfileId: opts.row.entry_profile_id,
    exitProfileId: opts.row.exit_profile_id,
  });
  const restored = relayPairConfigSchema.parse(conv.legacySnapshot);
  await writeRelayPairConfigOnly(opts.db, opts.row.id, restored);
  if (handoverRestoreFirst && opts.sshExec) {
    await finalizeTier2HandoverBackupOnHost(
      buildTier2HandoverHostContext({
        db: opts.db,
        masterKey: opts.masterKey,
        row: opts.row,
        sshExec: opts.sshExec,
        resolvedConfigPath: conv.resolvedLegacyExitXrayConfig,
      }),
    );
  }
}

export function conversionStatus(config: RelayPairConfig) {
  return {
    active: Boolean(config.legacyConversion),
    state: config.legacyConversion?.state ?? null,
    reuseLegacyTier2Vhost: conversionReusesLegacyTier2Vhost(config),
    blocksStandardApply: conversionBlocksStandardApply(config),
  };
}