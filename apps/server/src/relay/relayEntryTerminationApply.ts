import type { Database } from "bun:sqlite";
import type { TerminationMode } from "./chainRoutingCompile";
import {
  compileExitGatewayRouting,
  entryHopWantsEarlyTermination,
  loadChainRouting,
} from "./chainRoutingCompile";
import { findRelayPairForChain } from "../users/userProvisioning";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayRenderContext, configWithSyncedRatholePorts } from "./relayRenderContext";
import { relayPairConfigSchema, type RelayPairConfig, type RelayPairSecrets } from "./types";
import { planEntryTermination } from "./relayEntryTermination";
import { renderEntryRelayFiles, renderExitRelayFiles, type EntryRelayRenderOpts } from "./renderRelayBundle";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import {
  entrySidecarTlsDir,
  entrySidecarsRoot,
  renderEntrySidecarAuthFiles,
  renderEntrySidecarInstallScript,
} from "./relayEntrySidecarRender";
import {
  exitChainGatewayConfigPath,
  renderExitChainGatewayConfig,
  renderExitChainGatewaySystemdUnit,
} from "./relayExitChainGateway";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import type { SshExecFn } from "../vpn/sshExec";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
  type ProfileSshTarget,
} from "../vpn/mgmtTunnelTransport";
import { buildSftpUploadFn, type SftpUploadFile } from "../vpn/sshSftp";
import { allocatePortsForPair } from "./portAllocator";
import { backboneLayout } from "./relayBackboneLayout";
import {
  buildBackupScript,
  buildRestartUnitsShell,
  buildRollbackScript,
  buildStopDisableUnitsShell,
} from "./relayApplyPaths";
import { wrapPhaseScriptWithErrTrap } from "./relayApplyErrors";
import { effectiveRelaySftpFileMode } from "./relayRemoteFileMeta";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import { relayXrayBinFor, renderPinnedXrayInstallBlock } from "./relayXrayBinary";
import { renderPinnedSingBoxInstallBlock } from "./relaySingBoxInstall";
import { fetchRemoteSha256Digests, remoteArtifactDigestsMatch, desiredFileSha256 } from "./relayRemoteSha256";
import { isIsolatedRelayPair } from "./isolatedRelay";
import { isRelayPairStopped } from "./relayPairStopGuards";
import { backboneStatePath } from "./relayRenderContext";
import type { RelayRenderContext } from "./relayRenderContext";
import type { SftpUploadFn } from "./relayApply";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { resolvePersistedHealthyActiveTier } from "./xrayTieredBackbone/backboneRouting";
import { buildDefaultBackboneLadder } from "./xrayTieredBackbone/ladder";
import { backboneTlsLadderOpts } from "./xrayTieredBackbone/isolatedBackboneTls";
import { buildEntryTerminationHealthProbeShell } from "./entryTerminationHealthProbe";
import { buildTerminatedPublicPortsWaitShell } from "./entryTerminationPortHandoff";

const defaultSftpUpload = buildSftpUploadFn();

export type EntryTerminationApplyResult = {
  mode: TerminationMode;
  changed: boolean;
  restartedUnits: string[];
  ok?: boolean;
  failed?: boolean;
  rollbackIncomplete?: boolean;
  error?: string;
  rollbackErrors?: string[];
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function entryTerminatorUnits(ctx: RelayRenderContext, files: Record<string, string>): string[] {
  const sd = ctx.entry.systemd;
  const units = [sd.entrySidecarHy2, sd.entrySidecarHy2b, sd.entrySidecarTuic];
  if (files[`/etc/systemd/system/${sd.entrySidecarVision}`]) units.push(sd.entrySidecarVision);
  if (files[`/etc/systemd/system/${sd.entrySidecarXray}`]) units.push(sd.entrySidecarXray);
  return units;
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

const SIDECAR_VALIDATE_MARK = ".vpnmgr-validate";

const SIDECAR_VALIDATE_REL_PATHS = [
  "hy2/config.yaml",
  "hy2-b/config.yaml",
  "tuic/config.json",
  "vless-vision/config.json",
  "xray/config.json",
] as const;

/** Keep the real extension so xray and sing-box can detect the config format. */
function stagedSidecarPath(livePath: string): string {
  const slash = livePath.lastIndexOf("/");
  const dir = slash >= 0 ? livePath.slice(0, slash + 1) : "";
  const base = slash >= 0 ? livePath.slice(slash + 1) : livePath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return `${livePath}${SIDECAR_VALIDATE_MARK}`;
  return `${dir}${base.slice(0, dot)}${SIDECAR_VALIDATE_MARK}${base.slice(dot)}`;
}

function withStagedSidecarUploads(
  upload: Record<string, string>,
  sidecarRoot: string,
): { stagedUpload: Record<string, string>; stagedLivePaths: string[] } {
  const stagedUpload = { ...upload };
  const stagedLivePaths: string[] = [];
  for (const rel of SIDECAR_VALIDATE_REL_PATHS) {
    const live = `${sidecarRoot}/${rel}`;
    if (stagedUpload[live] == null) continue;
    stagedUpload[stagedSidecarPath(live)] = stagedUpload[live]!;
    delete stagedUpload[live];
    stagedLivePaths.push(live);
  }
  return { stagedUpload, stagedLivePaths };
}

function buildHy2StartupValidateShell(stagePath: string): string {
  const q = shellQuote(stagePath);
  return `hy2cfg=${q}
timeout 10 /usr/local/bin/hysteria server -c "$hy2cfg" </dev/null &
_hy2pid=$!
sleep 1
if ! kill -0 "$_hy2pid" 2>/dev/null; then
  echo "hysteria failed to stay up for $hy2cfg" >&2
  wait "$_hy2pid" 2>/dev/null || true
  exit 1
fi
kill "$_hy2pid" 2>/dev/null || true
wait "$_hy2pid" 2>/dev/null || true`;
}

function buildPromoteStagedSidecarsShell(livePaths: string[]): string {
  if (livePaths.length === 0) return "true";
  return livePaths
    .map(
      (live) =>
        `mv -f ${shellQuote(stagedSidecarPath(live))} ${shellQuote(live)}`,
    )
    .join("\n");
}

async function resolveHostTarget(
  db: Database,
  masterKey: Uint8Array,
  profileId: number,
): Promise<ProfileSshTarget> {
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
      `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(profileId);
  if (!profile) throw new Error(`VPN profile ${profileId} not found`);
  const credential = await decryptSshCredential(
    masterKey,
    profile.ssh_password_ciphertext,
    profile.ssh_password_nonce,
  );
  const endpoint = await resolveProfileSshEndpoint(db, profileId, {
    host: profile.host,
    port: profile.ssh_port,
  });
  return buildProfileSshTarget(
    endpoint,
    { host: profile.host, port: profile.ssh_port, user: profile.ssh_user, credential },
    { timeoutMs: 120_000 },
  );
}

function connFromTarget(target: ProfileSshTarget) {
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    credential: target.credential,
    timeoutMs: 120_000,
  };
}

async function sshOk(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  remoteScript: string,
  label: string,
): Promise<string> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: wrapPhaseScriptWithErrTrap(remoteScript),
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  if (res.code !== 0) {
    throw new Error(`${label} failed (exit ${res.code}): ${[res.stderr, res.stdout].filter(Boolean).join("\n")}`.trim());
  }
  return res.stdout ?? "";
}

async function readRemoteText(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  path: string,
): Promise<string | null> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: `if [ -f ${shellQuote(path)} ]; then cat ${shellQuote(path)}; else echo "__MISSING__"; fi`,
    timeoutMs: 60_000,
    stdoutLimit: 0,
  });
  if (res.code !== 0) {
    throw new Error(`Failed to read ${path}: ${res.stderr || res.stdout}`.trim());
  }
  const body = (res.stdout ?? "").replace(/\n$/, "");
  return body === "__MISSING__" ? null : (res.stdout ?? "");
}

async function fetchRemoteBase64(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  path: string,
): Promise<string> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: wrapPhaseScriptWithErrTrap(`base64 -w0 ${shellQuote(path)}`),
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  if (res.code !== 0) {
    throw new Error(`read ${path} failed (exit ${res.code}): ${res.stderr || res.stdout}`.trim());
  }
  const stdout = res.stdout ?? "";
  return Buffer.from(stdout.trim(), "base64").toString("utf8");
}

async function fetchRemoteBase64First(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  paths: string[],
): Promise<string> {
  let lastError: unknown;
  for (const path of paths) {
    try {
      return await fetchRemoteBase64(sshExec, target, path);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("sidecar TLS material not found on exit");
}

function uploadFilesFromRendered(files: Record<string, string>): SftpUploadFile[] {
  return Object.entries(files).map(([remotePath, content]) => ({
    remotePath,
    content,
    mode: effectiveRelaySftpFileMode(remotePath, content),
  }));
}

function buildEarlyTerminateFileMaps(opts: {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  renderCtx: RelayRenderContext;
  chainRouting: ReturnType<typeof loadChainRouting>;
  terminationPlan: ReturnType<typeof planEntryTermination>;
  subs: { token: string; disabled: boolean }[];
  entryRendered: Record<string, string>;
  exitRendered: Record<string, string>;
}): { entryUpload: Record<string, string>; exitUpload: Record<string, string> } {
  const entrySidecars = renderEntrySidecarAuthFiles({
    config: opts.config,
    secrets: opts.secrets,
    subscribers: opts.subs,
    ctx: opts.renderCtx,
    chainRouting: opts.chainRouting,
    plan: opts.terminationPlan,
  });
  const gatewayRouting = compileExitGatewayRouting(opts.chainRouting);
  const gatewayFiles: Record<string, string> = {
    [exitChainGatewayConfigPath(opts.renderCtx)]: renderExitChainGatewayConfig({
      syncKey: opts.secrets.subscriptionSyncKey,
      ctx: opts.renderCtx,
      gatewayRouting,
    }),
    [`/etc/systemd/system/${opts.renderCtx.exit.systemd.exitChainGw}`]: renderExitChainGatewaySystemdUnit(
      opts.renderCtx,
      relayXrayBinFor(opts.config),
    ),
  };
  return {
    entryUpload: { ...opts.entryRendered, ...entrySidecars },
    exitUpload: { ...opts.exitRendered, ...gatewayFiles },
  };
}

function remoteStateShowsEarlyTerminate(remoteState: string | null): boolean {
  if (!remoteState?.trim()) return false;
  try {
    const doc = JSON.parse(remoteState) as { mode?: string };
    return doc.mode === "early_terminate";
  } catch {
    return remoteState.includes("early_terminate");
  }
}

async function remoteEarlyTerminateArtifactsMatch(opts: {
  sshExec: SshExecFn;
  renderCtx: RelayRenderContext;
  entryTarget: ProfileSshTarget;
  exitTarget: ProfileSshTarget;
  statePath: string;
  entryUpload: Record<string, string>;
  exitUpload: Record<string, string>;
}): Promise<boolean> {
  const remoteState = await readRemoteText(opts.sshExec, opts.entryTarget, opts.statePath);
  if (!remoteStateShowsEarlyTerminate(remoteState)) return false;

  const skipState = new Set([opts.statePath]);
  const entryPaths = Object.keys(opts.entryUpload).filter((p) => !skipState.has(p));
  const exitPaths = Object.keys(opts.exitUpload);
  const tlsDir = entrySidecarTlsDir(opts.renderCtx);
  const tlsPaths = [`${tlsDir}/tls.crt`, `${tlsDir}/tls.key`];
  const [entryDigests, exitDigests, tlsDigests] = await Promise.all([
    fetchRemoteSha256Digests(opts.sshExec, opts.entryTarget, entryPaths),
    fetchRemoteSha256Digests(opts.sshExec, opts.exitTarget, exitPaths),
    fetchRemoteSha256Digests(opts.sshExec, opts.entryTarget, tlsPaths),
  ]);
  const sidecarRoot = entrySidecarsRoot(opts.renderCtx);
  const entrySidecarOnly = Object.fromEntries(
    Object.entries(opts.entryUpload).filter(
      ([p]) =>
        (p.startsWith(`${sidecarRoot}/`) || p.startsWith("/etc/systemd/system/entry-")) &&
        !skipState.has(p),
    ),
  );
  const exitGwPath = exitChainGatewayConfigPath(opts.renderCtx);
  const exitGwUnit = `/etc/systemd/system/${opts.renderCtx.exit.systemd.exitChainGw}`;
  const exitTerminationOnly = Object.fromEntries(
    Object.entries(opts.exitUpload).filter(([p]) => p === exitGwPath || p === exitGwUnit),
  );
  if (!remoteArtifactDigestsMatch(entrySidecarOnly, entryDigests)) return false;
  if (!remoteArtifactDigestsMatch(exitTerminationOnly, exitDigests)) return false;
  if (tlsDigests[tlsPaths[0]!] == null || tlsDigests[tlsPaths[1]!] == null) return false;
  return true;
}

function persistAllocatedPorts(db: Database, pairId: number, config: RelayPairConfig): RelayPairConfig {
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(JSON.stringify(config), pairId);
  return config;
}

function dockerAwareRestartScript(role: "entry" | "exit", units: string[], startUnits: string[]): string {
  const restart = units.map((u) => `systemctl restart ${shellQuote(u)}`).join("\n");
  const enable = startUnits
    .map(
      (u) =>
        `systemctl enable ${shellQuote(u)}\nif ! systemctl restart ${shellQuote(u)}; then systemctl start ${shellQuote(u)}; fi`,
    )
    .join("\n");
  const dockerUnits = [...new Set([...units, ...startUnits])];
  const dockerRestarts = dockerUnits
    .map((u) => `/docker/e2e-restart-sidecar-unit.sh ${shellQuote(u)}`)
    .join("\n");
  return `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  export ROLE=${role}
${dockerRestarts}
else
  systemctl daemon-reload
  ${restart}
  ${enable}
fi
`;
}

function buildTerminatorActiveSnapshotShell(stamp: string, units: string[]): string {
  if (units.length === 0) return "";
  const ulist = units.map((u) => shellQuote(u)).join(" ");
  return `base="/var/backups/vpn-manager-relay/${stamp}"
active="$base/terminator-active.txt"
: > "$active"
for u in ${ulist}; do
  a=$(systemctl is-active "$u" 2>/dev/null || echo inactive)
  echo "$u $a" >> "$active"
done
`;
}

function buildTerminatorActiveRestoreShell(stamp: string): string {
  return `base="/var/backups/vpn-manager-relay/${stamp}"
active="$base/terminator-active.txt"
if [ -f "$active" ]; then
  while read -r u state; do
    [ -n "$u" ] || continue
    case "$state" in
      active)
        systemctl enable "$u" 2>/dev/null || true
        systemctl restart "$u" || systemctl start "$u"
        ;;
      *)
        systemctl stop "$u" 2>/dev/null || true
        systemctl disable "$u" 2>/dev/null || true
        ;;
    esac
  done < "$active"
fi
`;
}

/** Idempotent reconcile of entry termination artifacts (no-op when DB mode is exit_only and hosts have no entry sidecars). */
export async function applyEntryTermination(opts: {
  db: Database;
  masterKey: Uint8Array;
  chainId: number;
  sshExec?: SshExecFn;
  sftpUpload?: SftpUploadFn;
}): Promise<EntryTerminationApplyResult> {
  const pair = findRelayPairForChain(opts.db, opts.chainId);
  if (!pair) {
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  const row = opts.db
    .query<
      {
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        apply_status: string;
        entry_profile_id: number;
        exit_profile_id: number;
      },
      [number]
    >(
      `SELECT config_json, secrets_ciphertext, secrets_nonce, apply_status, entry_profile_id, exit_profile_id
       FROM relay_pairs WHERE id = ?`,
    )
    .get(pair.pair_id);
  if (!row) {
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  let config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  secrets = await ensureRelaySecretsForRender(config, secrets);

  const chainRouting = loadChainRouting(opts.db, opts.chainId);
  const wantsEarly = entryHopWantsEarlyTermination(chainRouting);

  if (config.adoption != null || isRelayPairStopped(opts.db, pair.pair_id)) {
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  if (wantsEarly || config.allocatedPorts) {
    const allocatedPorts = allocatePortsForPair(opts.db, {
      pairId: pair.pair_id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      shareBackbone: config.shareBackbone !== false,
      yahooEnabled: (config.ratholeServices ?? []).some((s) => s.name === "yahoo"),
      yahooSlitokEnabled: (config.ratholeServices ?? []).some((s) => s.name === "yahoo_slitok"),
      chainGatewayPorts: wantsEarly,
    });
    config = persistAllocatedPorts(
      opts.db,
      pair.pair_id,
      relayPairConfigSchema.parse({ ...config, allocatedPorts }),
    );
  }

  let terminationPlan = planEntryTermination(chainRouting, config, secrets);
  const desiredMode: TerminationMode = terminationPlan.early ? "early_terminate" : "exit_only";

  if (!config.allocatedPorts || !isIsolatedRelayPair(config)) {
    return { mode: desiredMode, changed: false, restartedUnits: [] };
  }

  const renderCtx = buildRelayRenderContext({
    pairId: pair.pair_id,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
  });
  const layout = backboneLayout(renderCtx);
  const statePath = `${entrySidecarsRoot(renderCtx)}/state.json`;
  const installPath = `/usr/local/sbin/vpn-relay-install-entry-sidecars-${renderCtx.pairNs}.sh`;

  if (!opts.sshExec) {
    if (desiredMode === "early_terminate") {
      throw new Error("SSH is not configured; entry termination cannot be deployed.");
    }
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  const entryProfileId = row.entry_profile_id;
  const exitProfileId = row.exit_profile_id;
  const entryTarget = await resolveHostTarget(opts.db, opts.masterKey, entryProfileId);
  const exitTarget = await resolveHostTarget(opts.db, opts.masterKey, exitProfileId);
  const sftpUpload = opts.sftpUpload ?? defaultSftpUpload;

  const remoteState = await readRemoteText(opts.sshExec, entryTarget, statePath);
  const remoteMode: TerminationMode | null = remoteState?.includes("early_terminate")
    ? "early_terminate"
    : remoteState?.includes("exit_only")
      ? "exit_only"
      : null;

  if (desiredMode === "exit_only" && remoteMode !== "early_terminate") {
    const leftover = await readRemoteText(
      opts.sshExec,
      entryTarget,
      `${entrySidecarsRoot(renderCtx)}/hy2/config.yaml`,
    );
    if (!leftover?.trim()) {
      return { mode: "exit_only", changed: false, restartedUnits: [] };
    }
  }

  const prevTiered = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
  if (config.allocatedPorts) {
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
  }
  // The docker API server is started before RELAY_E2E_DOCKER_VISION is exported.
  // Turn vision/xray entry sidecars on for this apply only, then restore the process env.
  const prevDockerVision = process.env.RELAY_E2E_DOCKER_VISION;
  if (config.relayE2eDockerMode === true && desiredMode === "early_terminate") {
    process.env.RELAY_E2E_DOCKER_VISION = "1";
  }

  try {
  // Vision, yahoo, h3, and xreality are gated on RELAY_E2E_DOCKER_VISION.
  // Recompute after the docker apply flag so backbone drops those public forwards.
  terminationPlan = planEntryTermination(chainRouting, config, secrets);
  const pairIds = {
    pairId: pair.pair_id,
    entryProfileId,
    exitProfileId,
  };
  let persistedActiveTier: string | null | undefined;
  if (usesXrayTieredBackbone(config)) {
    const activeTierContent = await readRemoteText(opts.sshExec, entryTarget, layout.activeTierPath);
    const stateJson = await readRemoteText(opts.sshExec, entryTarget, backboneStatePath(renderCtx));
    const ladder = buildDefaultBackboneLadder(config, backboneTlsLadderOpts(config));
    persistedActiveTier = resolvePersistedHealthyActiveTier(ladder, {
      activeTierFileContent: activeTierContent ?? undefined,
      stateJson: stateJson ?? undefined,
    });
  }
  const relayRenderOpts: EntryRelayRenderOpts = {
    ...(terminationPlan.early ? { chainRouting, terminationPlan } : { terminationPlan }),
    persistedActiveTier,
  };
  const subs = listRelaySubscribers(opts.db, pair.pair_id).map((s) => ({
    token: s.token,
    disabled: s.disabled === 1,
  }));
  const entryRendered = renderEntryRelayFiles(
    config,
    secrets,
    undefined,
    subs,
    renderCtx,
    pairIds,
    relayRenderOpts,
  ).files;
  const exitRendered = {
    ...renderExitRelayFiles(
      config,
      secrets,
      undefined,
      renderCtx,
      pairIds,
      relayRenderOpts,
    ).files,
    ...renderExitSidecarAuthFiles({
      config,
      secrets,
      subscribers: subs,
      ctx: renderCtx,
      entryRouting: chainRouting.entry,
      exitRouting: chainRouting.exit,
      entryLocalTermination: terminationPlan.early,
    }),
  };

  const stamp = backupStamp();
  const entryBackupPaths = [
    layout.xrayConfigPath,
    layout.ladderPath,
    layout.xrayActiveRoutingPath,
    statePath,
    `${entrySidecarsRoot(renderCtx)}/hy2/config.yaml`,
    `${entrySidecarsRoot(renderCtx)}/hy2-b/config.yaml`,
    `${entrySidecarsRoot(renderCtx)}/tuic/config.json`,
    `${entrySidecarsRoot(renderCtx)}/vless-vision/config.json`,
    `${entrySidecarsRoot(renderCtx)}/xray/config.json`,
    `${entrySidecarTlsDir(renderCtx)}/tls.crt`,
    `${entrySidecarTlsDir(renderCtx)}/tls.key`,
    ...entryTerminatorUnits(renderCtx, {
      [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarVision}`]: "1",
      [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarXray}`]: "1",
    }).map((u) => `/etc/systemd/system/${u}`),
  ];
  const exitBackupPaths = [
    layout.xrayExitConfigPath,
    layout.udpExitPath,
    exitChainGatewayConfigPath(renderCtx),
    `/etc/systemd/system/${renderCtx.exit.systemd.exitChainGw}`,
  ];
  const entryUnits = [
    layout.backboneUnit,
    ...entryTerminatorUnits(renderCtx, {
      [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarVision}`]: "1",
      [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarXray}`]: "1",
    }),
  ];
  const exitUnits = [layout.xrayExitUnit, renderCtx.exit.systemd.exitChainGw];

  const earlyTerminateMaps = buildEarlyTerminateFileMaps({
    config,
    secrets,
    renderCtx,
    chainRouting,
    terminationPlan,
    subs,
    entryRendered,
    exitRendered,
  });

  if (desiredMode === "early_terminate" && remoteMode === "early_terminate") {
    const remoteMatches = await remoteEarlyTerminateArtifactsMatch({
      sshExec: opts.sshExec,
      renderCtx,
      entryTarget,
      exitTarget,
      statePath,
      entryUpload: earlyTerminateMaps.entryUpload,
      exitUpload: earlyTerminateMaps.exitUpload,
    });
    if (remoteMatches) {
      return { mode: "early_terminate", changed: false, restartedUnits: [] };
    }
  }

  const terminatorUnitsForBackup = entryTerminatorUnits(renderCtx, {
    [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarVision}`]: "1",
    [`/etc/systemd/system/${renderCtx.entry.systemd.entrySidecarXray}`]: "1",
  });

  const rollback = async (): Promise<string[]> => {
    const errors: string[] = [];
    try {
      await sshOk(
        opts.sshExec!,
        entryTarget,
        `${buildRollbackScript(
          stamp,
          entryBackupPaths,
          buildRestartUnitsShell([layout.backboneUnit], { daemonReload: false }),
          {
            createdPaths: entryBackupPaths,
            unitNames: entryUnits,
          },
        )}
${buildTerminatorActiveRestoreShell(stamp)}
if [ -f /docker/e2e-mode ]; then
  if ! compgen -G "/etc/vpn-relay/bb-*-entry/backbone.json" >/dev/null; then
    if ! pgrep -x rathole >/dev/null; then
      rathole -s /etc/vpn-relay/rathole-server.toml >>/tmp/rathole-entry.log 2>&1 &
    fi
  fi
else
  systemctl restart ${shellQuote(layout.backboneUnit)}
fi
`,
        "entry rollback",
      );
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    try {
      await sshOk(
        opts.sshExec!,
        exitTarget,
        `${buildRollbackScript(
          stamp,
          exitBackupPaths,
          buildRestartUnitsShell([renderCtx.exit.systemd.backboneXrayExit], { daemonReload: false }),
          {
            createdPaths: exitBackupPaths,
            unitNames: exitUnits,
          },
        )}
if [ -f /docker/e2e-mode ]; then :; else systemctl restart ${shellQuote(renderCtx.exit.systemd.backboneXrayExit)}; fi
`,
        "exit rollback",
      );
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    return errors;
  };

  try {
    await sshOk(
      opts.sshExec,
      entryTarget,
      `${buildBackupScript(stamp, entryBackupPaths, entryUnits)}
${buildTerminatorActiveSnapshotShell(stamp, terminatorUnitsForBackup)}`,
      "entry backup",
    );
    await sshOk(
      opts.sshExec,
      exitTarget,
      buildBackupScript(stamp, exitBackupPaths, exitUnits),
      "exit backup",
    );

    if (desiredMode === "early_terminate") {
      return await enableEarlyTerminate({
        db: opts.db,
        sshExec: opts.sshExec,
        sftpUpload,
        config,
        secrets,
        renderCtx,
        layout,
        chainRouting,
        terminationPlan,
        subs,
        entryRendered,
        exitRendered,
        entryTarget,
        exitTarget,
        installPath,
        statePath,
      });
    }

    return await revertToExitOnly({
      sshExec: opts.sshExec,
      sftpUpload,
      config,
      renderCtx,
      layout,
      entryRendered,
      exitRendered,
      entryTarget,
      exitTarget,
      statePath,
    });
  } catch (error) {
    const rollbackErrors = await rollback();
    const message = error instanceof Error ? error.message : String(error);
    if (rollbackErrors.length > 0) {
      throw Object.assign(new Error(`${message}; rollback incomplete: ${rollbackErrors.join("; ")}`), {
        entryTerminationFailed: true,
        rollbackIncomplete: true,
        rollbackErrors,
      });
    }
    throw error;
  } finally {
    if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
  }
  } finally {
    if (prevDockerVision === undefined) delete process.env.RELAY_E2E_DOCKER_VISION;
    else process.env.RELAY_E2E_DOCKER_VISION = prevDockerVision;
  }
}

async function enableEarlyTerminate(opts: {
  db: Database;
  sshExec: SshExecFn;
  sftpUpload: SftpUploadFn;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  renderCtx: RelayRenderContext;
  layout: ReturnType<typeof backboneLayout>;
  chainRouting: ReturnType<typeof loadChainRouting>;
  terminationPlan: ReturnType<typeof planEntryTermination>;
  subs: { token: string; disabled: boolean }[];
  entryRendered: Record<string, string>;
  exitRendered: Record<string, string>;
  entryTarget: ProfileSshTarget;
  exitTarget: ProfileSshTarget;
  installPath: string;
  statePath: string;
}): Promise<EntryTerminationApplyResult> {
  const installScript = renderEntrySidecarInstallScript();
  await opts.sftpUpload(
    connFromTarget(opts.entryTarget),
    [{ remotePath: opts.installPath, content: installScript, mode: 0o755 }],
    opts.sshExec,
  );
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    `chmod +x ${shellQuote(opts.installPath)}\n${shellQuote(opts.installPath)}`,
    "entry sidecar install preflight",
  );
  const pinnedInstall = `set -euo pipefail
arch=$(uname -m)
${renderPinnedXrayInstallBlock()}
${renderPinnedSingBoxInstallBlock()}
`;
  await sshOk(opts.sshExec, opts.entryTarget, pinnedInstall, "entry pinned xray and sing-box install");
  await sshOk(opts.sshExec, opts.exitTarget, pinnedInstall, "exit pinned xray install");

  const entryCertOverride = opts.config.sidecarTls?.entryCertPath?.trim();
  const entryKeyOverride = opts.config.sidecarTls?.entryKeyPath?.trim();
  if (entryCertOverride && entryKeyOverride) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      `test -f ${shellQuote(entryCertOverride)} && test -f ${shellQuote(entryKeyOverride)}`,
      "entryCertPath preflight",
    );
  } else {
    const { certPath, keyPath } = requireTuicTlsPaths(opts.secrets, opts.config, opts.renderCtx);
    const cert = await fetchRemoteBase64First(opts.sshExec, opts.exitTarget, [
      certPath,
      "/opt/vpn-manager/test-tuic/tuic.crt",
      "/opt/vpn-manager/test-hy2/tls.crt",
    ]);
    const key = await fetchRemoteBase64First(opts.sshExec, opts.exitTarget, [
      keyPath,
      "/opt/vpn-manager/test-tuic/tuic.key",
      "/opt/vpn-manager/test-hy2/tls.key",
    ]);
    const tlsDir = entrySidecarTlsDir(opts.renderCtx);
    await sshOk(opts.sshExec, opts.entryTarget, `mkdir -p ${shellQuote(tlsDir)}`, "entry tls dir");
    await opts.sftpUpload(
      connFromTarget(opts.entryTarget),
      [
        { remotePath: `${tlsDir}/tls.crt`, content: cert, mode: 0o600 },
        { remotePath: `${tlsDir}/tls.key`, content: key, mode: 0o600 },
      ],
      opts.sshExec,
    );
  }

  const { entryUpload: earlyMapsEntry, exitUpload: earlyMapsExit } = buildEarlyTerminateFileMaps({
    config: opts.config,
    secrets: opts.secrets,
    renderCtx: opts.renderCtx,
    chainRouting: opts.chainRouting,
    terminationPlan: opts.terminationPlan,
    subs: opts.subs,
    entryRendered: opts.entryRendered,
    exitRendered: opts.exitRendered,
  });
  const entryUpload = {
    ...earlyMapsEntry,
    [opts.statePath]: `${JSON.stringify({ mode: "early_terminate", appliedAt: new Date().toISOString() }, null, 2)}\n`,
  };
  const exitUpload = earlyMapsExit;

  const desiredEntryBackbone = entryUpload[opts.layout.xrayConfigPath] ?? "";
  const desiredExitBackbone = exitUpload[opts.layout.xrayExitConfigPath] ?? "";
  const [entryDigestBefore, exitDigestBefore] = await Promise.all([
    fetchRemoteSha256Digests(opts.sshExec, opts.entryTarget, [opts.layout.xrayConfigPath]),
    fetchRemoteSha256Digests(opts.sshExec, opts.exitTarget, [opts.layout.xrayExitConfigPath]),
  ]);
  const entryBackboneChanged =
    !desiredEntryBackbone ||
    entryDigestBefore[opts.layout.xrayConfigPath] !== desiredFileSha256(desiredEntryBackbone);
  const exitBackboneChanged =
    !desiredExitBackbone ||
    exitDigestBefore[opts.layout.xrayExitConfigPath] !== desiredFileSha256(desiredExitBackbone);

  const sidecarRoot = entrySidecarsRoot(opts.renderCtx);
  const { stagedUpload: entryUploadStaged, stagedLivePaths } = withStagedSidecarUploads(
    entryUpload,
    sidecarRoot,
  );
  await opts.sftpUpload(
    connFromTarget(opts.entryTarget),
    uploadFilesFromRendered(entryUploadStaged),
    opts.sshExec,
  );
  await opts.sftpUpload(connFromTarget(opts.exitTarget), uploadFilesFromRendered(exitUpload), opts.sshExec);

  const xrayBin = relayXrayBinFor(opts.config);
  const xrayTest = (cfg: string, extra = "") =>
    `${shellQuote(xrayBin)} run -test -c ${shellQuote(cfg)}${extra}`;
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    xrayTest(opts.layout.xrayConfigPath, ` -c ${shellQuote(opts.layout.xrayActiveRoutingPath)}`),
    "validate entry backbone",
  );
  const entryXrayStage = stagedSidecarPath(`${sidecarRoot}/xray/config.json`);
  if (entryUploadStaged[entryXrayStage]) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      xrayTest(entryXrayStage),
      "validate entry xray sidecar",
    );
  }
  await sshOk(
    opts.sshExec,
    opts.exitTarget,
    `${xrayTest(opts.layout.xrayExitConfigPath)}
${xrayTest(exitChainGatewayConfigPath(opts.renderCtx))}`,
    "validate exit backbone and chain gateway",
  );

  const validateLines: string[] = ["set -euo pipefail"];
  if (entryUpload[`${sidecarRoot}/tuic/config.json`]) {
    validateLines.push(
      `/usr/local/bin/sing-box check -c ${shellQuote(stagedSidecarPath(`${sidecarRoot}/tuic/config.json`))}`,
    );
  }
  if (entryUpload[`${sidecarRoot}/vless-vision/config.json`]) {
    validateLines.push(
      `/usr/local/bin/sing-box check -c ${shellQuote(stagedSidecarPath(`${sidecarRoot}/vless-vision/config.json`))}`,
    );
  }
  if (entryUpload[`${sidecarRoot}/hy2/config.yaml`]) {
    validateLines.push(buildHy2StartupValidateShell(stagedSidecarPath(`${sidecarRoot}/hy2/config.yaml`)));
  }
  if (entryUpload[`${sidecarRoot}/hy2-b/config.yaml`]) {
    validateLines.push(buildHy2StartupValidateShell(stagedSidecarPath(`${sidecarRoot}/hy2-b/config.yaml`)));
  }
  if (validateLines.length > 1) {
    await sshOk(opts.sshExec, opts.entryTarget, validateLines.join("\n"), "validate entry sidecar configs");
  }
  if (stagedLivePaths.length > 0) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      buildPromoteStagedSidecarsShell(stagedLivePaths),
      "promote staged entry sidecar configs",
    );
  }

  const restartedUnits: string[] = [];
  const terminatorUnits = entryTerminatorUnits(opts.renderCtx, entryUpload);

  // early_terminate adds chain-dial-in / chain-gw inbounds (not a noop render drift).
  // Restart exit backbone + chain gateway units once when configs change; active tier
  // is preserved via backbone state (#152) across the restart.
  const exitRestart = exitBackboneChanged ? [opts.renderCtx.exit.systemd.backboneXrayExit] : [];
  const exitStart = [opts.renderCtx.exit.systemd.exitChainGw];
  await sshOk(
    opts.sshExec,
    opts.exitTarget,
    dockerAwareRestartScript("exit", exitRestart, exitStart),
    "restart exit chain gateway",
  );
  restartedUnits.push(...exitStart, ...exitRestart);

  const entryRestart = entryBackboneChanged ? [opts.layout.backboneUnit] : [];
  if (entryRestart.length > 0) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      dockerAwareRestartScript("entry", entryRestart, []),
      "restart entry backbone",
    );
    restartedUnits.push(...entryRestart);
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      buildTerminatedPublicPortsWaitShell(
        opts.terminationPlan,
        configWithSyncedRatholePorts(opts.renderCtx, opts.config),
      ),
      "wait terminated public ports released",
    );
  }
  if (terminatorUnits.length > 0) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      dockerAwareRestartScript("entry", [], terminatorUnits),
      "restart entry terminators",
    );
    restartedUnits.push(...terminatorUnits);
  }

  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    buildEntryTerminationHealthProbeShell({
      mode: "early_terminate",
      terminatorUnits,
      renderCtx: opts.renderCtx,
    }),
    "entry termination health probe",
  );

  return { mode: "early_terminate", changed: true, restartedUnits };
}

async function revertToExitOnly(opts: {
  sshExec: SshExecFn;
  sftpUpload: SftpUploadFn;
  config: RelayPairConfig;
  renderCtx: RelayRenderContext;
  layout: ReturnType<typeof backboneLayout>;
  entryRendered: Record<string, string>;
  exitRendered: Record<string, string>;
  entryTarget: ProfileSshTarget;
  exitTarget: ProfileSshTarget;
  statePath: string;
}): Promise<EntryTerminationApplyResult> {
  const terminatorUnits = entryTerminatorUnits(opts.renderCtx, {
    [`/etc/systemd/system/${opts.renderCtx.entry.systemd.entrySidecarVision}`]: "1",
    [`/etc/systemd/system/${opts.renderCtx.entry.systemd.entrySidecarXray}`]: "1",
  });
  const desiredEntryBackbone = opts.entryRendered[opts.layout.xrayConfigPath] ?? "";
  const desiredExitBackbone = opts.exitRendered[opts.layout.xrayExitConfigPath] ?? "";
  const [entryDigBefore, exitDigBefore] = await Promise.all([
    fetchRemoteSha256Digests(opts.sshExec, opts.entryTarget, [opts.layout.xrayConfigPath]),
    fetchRemoteSha256Digests(opts.sshExec, opts.exitTarget, [opts.layout.xrayExitConfigPath]),
  ]);
  const entryBackboneChanged =
    !desiredEntryBackbone ||
    entryDigBefore[opts.layout.xrayConfigPath] !== desiredFileSha256(desiredEntryBackbone);
  const exitBackboneChanged =
    !desiredExitBackbone ||
    exitDigBefore[opts.layout.xrayExitConfigPath] !== desiredFileSha256(desiredExitBackbone);

  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    `${buildStopDisableUnitsShell(terminatorUnits)}
rm -rf ${shellQuote(entrySidecarsRoot(opts.renderCtx))}
mkdir -p ${shellQuote(entrySidecarsRoot(opts.renderCtx))}
`,
    "stop entry terminators",
  );

  await opts.sftpUpload(
    connFromTarget(opts.entryTarget),
    uploadFilesFromRendered({
      ...opts.entryRendered,
      [opts.statePath]: `${JSON.stringify({ mode: "exit_only", appliedAt: new Date().toISOString() }, null, 2)}\n`,
    }),
    opts.sshExec,
  );
  await opts.sftpUpload(
    connFromTarget(opts.exitTarget),
    uploadFilesFromRendered(opts.exitRendered),
    opts.sshExec,
  );

  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    `${shellQuote(relayXrayBinFor(opts.config))} run -test -c ${shellQuote(opts.layout.xrayConfigPath)} -c ${shellQuote(opts.layout.xrayActiveRoutingPath)}`,
    "validate reverted entry backbone",
  );

  const restartedUnits: string[] = [...terminatorUnits];
  if (exitBackboneChanged) {
    await sshOk(
      opts.sshExec,
      opts.exitTarget,
      `systemctl stop ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true
systemctl disable ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true
${dockerAwareRestartScript("exit", [opts.renderCtx.exit.systemd.backboneXrayExit], [])}`,
      "stop exit chain gateway and restart exit backbone",
    );
    restartedUnits.push(opts.renderCtx.exit.systemd.backboneXrayExit);
  } else {
    await sshOk(
      opts.sshExec,
      opts.exitTarget,
      `systemctl stop ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true
systemctl disable ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true`,
      "stop exit chain gateway",
    );
  }
  if (entryBackboneChanged) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      dockerAwareRestartScript("entry", [opts.layout.backboneUnit], []),
      "restart entry backbone after revert",
    );
    restartedUnits.push(opts.layout.backboneUnit);
  }
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    buildEntryTerminationHealthProbeShell({
      mode: "exit_only",
      terminatorUnits: [],
      renderCtx: opts.renderCtx,
    }),
    "exit_only health probe",
  );

  return {
    mode: "exit_only",
    changed: true,
    restartedUnits,
  };
}
