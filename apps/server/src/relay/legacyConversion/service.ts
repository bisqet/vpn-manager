import type { Database } from "bun:sqlite";
import { activeCdnFallback } from "../cdnFallback/schema";
import { ensureCdnFallbackSecrets } from "../cdnFallback/secrets";
import { writeRelayPairConfigOnly } from "../cdnFallback/routePersist";
import {
  listRelaySubscriberDetailRows,
  RELAY_SUBSCRIBER_LINKS_FIELD,
  updateRelaySubscriberArtifacts,
} from "../../db/relaySubscriberSecrets";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relaySecretsCrypto";
import { buildRelayRenderContext } from "../relayRenderContext";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../renderRelayBundle";
import { buildExitRelayApplyPhases } from "../applyPhases";
import {
  allocatePortsForPair,
  planPortsForPair,
  releasePortsForPair,
} from "../portAllocator";
import { applyRelayPairCore } from "../relayApply";
import { refreshRelaySubscriberArtifactsInDb } from "../relaySubscriberSync";
import { relayPairConfigSchema, type RelayPairConfig } from "../types";
import { usesXrayTieredBackbone } from "../xrayTieredBackbone/transport";
import { resolvePairEffectiveBackboneMode } from "../resolvePairBackboneMode";
import { busyKeysForProfileDuringConversion } from "./busyPorts";
import {
  cleanupSoakSatisfied,
  conversionBlocksStandardApply,
  isLegacyTieredPairForConversion,
} from "./helpers";
import { legacyConversionSchema } from "./schema";
import {
  applyLegacyTier2PortPins,
  conversionReusesLegacyTier2Vhost,
  exitApplyPlanTouchesNginx,
} from "./tier2Reuse";
import {
  assertScopedCleanupUnitsSafe,
  LEGACY_CONVERSION_ENTRY_UNITS,
  LEGACY_CONVERSION_EXIT_UNITS,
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
import { loadChainRoutingForRelayPair } from "../chainRoutingCompile";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";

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
): RelayPairConfig {
  const pinned = applyLegacyTier2PortPins(allocated);
  return {
    ...config,
    shareBackbone: true,
    allocatedPorts: pinned,
    legacyConversion: config.legacyConversion,
  };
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
  const nextConfig = plannedConfig(config, allocated);
  nextConfig.legacyConversion = {
    state: "staged",
    reuseLegacyTier2Vhost: true,
    committedAt: new Date().toISOString(),
    legacySnapshot: structuredClone(config) as Record<string, unknown>,
  };

  let secrets = await decryptRelaySecrets(opts.masterKey, opts.row.secrets_ciphertext, opts.row.secrets_nonce);
  secrets = ensureCdnFallbackSecrets(secrets).secrets;
  const renderCtx = buildRelayRenderContext({
    pairId: opts.row.id,
    entryProfileId: opts.row.entry_profile_id,
    exitProfileId: opts.row.exit_profile_id,
    config: nextConfig,
  });

  const entryFiles = renderEntryRelayFiles(nextConfig, secrets).files;
  const exitFiles = renderExitRelayFiles(nextConfig, secrets).files;

  const exitPhasePaths = buildExitRelayApplyPhases({
    backupStamp: "dry-run",
    backupPaths: [],
    config: nextConfig,
    renderCtx,
    conversionParallelStage: true,
    xrayTieredBackbone: usesXrayTieredBackbone(nextConfig),
    changedPaths: new Set(Object.keys(exitFiles)),
    desiredPaths: new Set(Object.keys(exitFiles)),
  })
    .flatMap((p) => [p.script])
    .join("\n");

  const nginxTouched =
    exitApplyPlanTouchesNginx(Object.keys(exitFiles)) ||
    exitApplyPlanTouchesNginx([exitPhasePaths]) ||
    Object.keys(exitFiles).some((p) => p.includes("nginx") && p.endsWith(".conf"));

  const subs = listRelaySubscriberDetailRows(opts.db, opts.row.id);
  const entryRouting = loadChainRoutingForRelayPair(opts.db, opts.row.id).entry;
  const subscriptionLinks: { subscriberId: number; links: string[] }[] = [];
  for (const sub of subs) {
    const built = enrichRelaySubscriberArtifacts(
      nextConfig,
      secrets,
      { displayName: sub.display_name, token: sub.token },
      buildRelaySubscriberArtifacts(nextConfig, secrets, {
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
    legacyUnitsPreserved: {
      entry: [...LEGACY_CONVERSION_ENTRY_UNITS],
      exit: [...LEGACY_CONVERSION_EXIT_UNITS],
    },
    hy2SniffOnIsolatedSidecars: hy2Sniff,
    subscriptionLinks,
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

  const next: RelayPairConfig = {
    ...config,
    shareBackbone: true,
    allocatedPorts: allocated,
    legacyConversion: legacyConversionSchema.parse({
      state: "staged",
      reuseLegacyTier2Vhost: true,
      committedAt: new Date().toISOString(),
      legacySnapshot: structuredClone(config) as Record<string, unknown>,
    }),
  };

  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
  return next;
}

export async function stageConversionApply(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec: SshExecFn;
}): Promise<{ backupStamp: string | null }> {
  const config = parseRowConfig(opts.row);
  if (config.legacyConversion?.state !== "staged") {
    throw new Error("conversion must be committed (staged) before stage apply");
  }
  const result = await applyRelayPairCore({
    db: opts.db,
    masterKey: opts.masterKey,
    relayPairId: opts.row.id,
    sshExec: opts.sshExec,
    conversionParallelStage: true,
    force: true,
  });
  const stagedAt = new Date().toISOString();
  const next = {
    ...config,
    legacyConversion: {
      ...config.legacyConversion!,
      stagedAt,
      stageBackupStamp: result.backupStamp ?? config.legacyConversion?.stageBackupStamp,
    },
  };
  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
  return { backupStamp: result.backupStamp };
}

export async function switchConversionSubscription(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
}): Promise<void> {
  const config = parseRowConfig(opts.row);
  if (config.legacyConversion?.state !== "staged") {
    throw new Error("stage apply must complete before subscription switch");
  }
  if (!isTieredIsolatedPair(config)) {
    throw new Error("pair has no isolated allocation");
  }
  const secrets = await decryptRelaySecrets(opts.masterKey, opts.row.secrets_ciphertext, opts.row.secrets_nonce);
  const subs = listRelaySubscriberDetailRows(opts.db, opts.row.id);
  const snapshots: Record<string, { linksB64Lines: string }> = {
    ...(config.legacyConversion.subscriberSnapshots ?? {}),
  };
  for (const sub of subs) {
    if (!snapshots[String(sub.id)]) {
      snapshots[String(sub.id)] = { linksB64Lines: sub[RELAY_SUBSCRIBER_LINKS_FIELD] };
    }
    refreshRelaySubscriberArtifactsInDb({
      db: opts.db,
      relayPairId: opts.row.id,
      subId: sub.id,
      config,
      secrets,
    });
  }
  const switchedAt = new Date().toISOString();
  const next: RelayPairConfig = {
    ...config,
    legacyConversion: {
      ...config.legacyConversion!,
      state: "cutover",
      switchedAt,
      subscriberSnapshots: snapshots,
    },
  };
  await writeRelayPairConfigOnly(opts.db, opts.row.id, next);
}

export async function runConversionCleanup(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: ConversionRow;
  sshExec: SshExecFn;
  force?: boolean;
}): Promise<void> {
  const config = parseRowConfig(opts.row);
  if (config.legacyConversion?.state !== "cutover") {
    throw new Error("subscription switch required before legacy cleanup");
  }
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
  if (!conv) throw new Error("no conversion in progress");

  if (opts.sshExec && (conv.state === "staged" || conv.state === "cutover")) {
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

  if (conv.state === "cutover" && conv.subscriberSnapshots) {
    for (const [subId, snap] of Object.entries(conv.subscriberSnapshots)) {
      const id = Number(subId);
      if (!Number.isFinite(id)) continue;
      updateRelaySubscriberArtifacts(opts.db, id, { linksB64Lines: snap.linksB64Lines });
    }
  }

  releasePortsForPair(opts.db, opts.row.id, {
    releaseSharedBackboneIfUnused: true,
    entryProfileId: opts.row.entry_profile_id,
    exitProfileId: opts.row.exit_profile_id,
  });
  const restored = relayPairConfigSchema.parse(conv.legacySnapshot);
  await writeRelayPairConfigOnly(opts.db, opts.row.id, restored);
}

export function conversionStatus(config: RelayPairConfig) {
  return {
    active: Boolean(config.legacyConversion),
    state: config.legacyConversion?.state ?? null,
    reuseLegacyTier2Vhost: conversionReusesLegacyTier2Vhost(config),
    blocksStandardApply: conversionBlocksStandardApply(config),
  };
}