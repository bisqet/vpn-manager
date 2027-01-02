import type { Database } from "bun:sqlite";
import type { TerminationMode } from "./chainRoutingCompile";
import {
  compileExitGatewayRouting,
  entryHopWantsEarlyTermination,
  loadChainRouting,
} from "./chainRoutingCompile";
import { findRelayPairForChain } from "../users/userProvisioning";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayRenderContext } from "./relayRenderContext";
import { relayPairConfigSchema, type RelayPairConfig, type RelayPairSecrets } from "./types";
import { planEntryTermination } from "./relayEntryTermination";
import { renderEntryRelayFiles, renderExitRelayFiles, type EntryRelayRenderOpts } from "./renderRelayBundle";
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
import { buildBackupScript, buildRollbackScript, buildStopDisableUnitsShell } from "./relayApplyPaths";
import { wrapPhaseScriptWithErrTrap } from "./relayApplyErrors";
import { effectiveRelaySftpFileMode } from "./relayRemoteFileMeta";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import { relayXrayBinFor, renderPinnedXrayInstallBlock } from "./relayXrayBinary";
import { isIsolatedRelayPair } from "./isolatedRelay";
import { isRelayPairStopped } from "./relayPairStopGuards";
import type { RelayRenderContext } from "./relayRenderContext";
import type { SftpUploadFn } from "./relayApply";

const defaultSftpUpload = buildSftpUploadFn();

export type EntryTerminationApplyResult = {
  mode: TerminationMode;
  changed: boolean;
  restartedUnits: string[];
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
  const stdout = await sshOk(
    sshExec,
    target,
    `base64 -w0 ${shellQuote(path)}`,
    `read ${path}`,
  );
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

  for (const [path, content] of Object.entries(opts.entryUpload)) {
    if (path === opts.statePath) continue;
    const remote = await readRemoteText(opts.sshExec, opts.entryTarget, path);
    if (remote === null || remote.trim() !== content.trim()) return false;
  }
  for (const [path, content] of Object.entries(opts.exitUpload)) {
    const remote = await readRemoteText(opts.sshExec, opts.exitTarget, path);
    if (remote === null || remote.trim() !== content.trim()) return false;
  }

  const tlsDir = entrySidecarTlsDir(opts.renderCtx);
  if ((await readRemoteText(opts.sshExec, opts.entryTarget, `${tlsDir}/tls.crt`)) === null) return false;
  if ((await readRemoteText(opts.sshExec, opts.entryTarget, `${tlsDir}/tls.key`)) === null) return false;
  return true;
}

function persistAllocatedPorts(db: Database, pairId: number, config: RelayPairConfig): RelayPairConfig {
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(JSON.stringify(config), pairId);
  return config;
}

function dockerAwareRestartScript(role: "entry" | "exit", units: string[], startUnits: string[]): string {
  const restart = units.map((u) => `systemctl restart ${shellQuote(u)} || true`).join("\n");
  const enable = startUnits
    .map((u) => `systemctl enable ${shellQuote(u)} || true\nsystemctl restart ${shellQuote(u)} || systemctl start ${shellQuote(u)}`)
    .join("\n");
  return `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh ${role}
else
  systemctl daemon-reload || true
  ${restart}
  ${enable}
fi
`;
}

function healthProbeScript(opts: {
  mode: TerminationMode;
  ctx: RelayRenderContext;
  hy2Port: number | undefined;
}): string {
  const hy2 = opts.hy2Port ?? 0;
  if (opts.mode === "early_terminate") {
    return `set -euo pipefail
sleep 1
ss -lunpH 2>/dev/null | grep -qE ":${hy2}\\\\b" || ss -lunp 2>/dev/null | grep -qE ":${hy2}\\\\b"
echo ENTRY_TERMINATION_HEALTH_OK
`;
  }
  return `set -euo pipefail
sleep 1
echo ENTRY_TERMINATION_HEALTH_OK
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

  const pairIds = {
    pairId: pair.pair_id,
    entryProfileId,
    exitProfileId,
  };
  const relayRenderOpts: EntryRelayRenderOpts = terminationPlan.early
    ? { chainRouting, terminationPlan }
    : { terminationPlan };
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
  const exitRendered = renderExitRelayFiles(
    config,
    secrets,
    undefined,
    renderCtx,
    pairIds,
    relayRenderOpts,
  ).files;

  const stamp = backupStamp();
  const entryBackupPaths = [
    layout.xrayConfigPath,
    layout.ladderPath,
    layout.xrayActiveRoutingPath,
    statePath,
    `${entrySidecarsRoot(renderCtx)}/hy2/config.yaml`,
    `${entrySidecarsRoot(renderCtx)}/hy2-b/config.yaml`,
    `${entrySidecarsRoot(renderCtx)}/tuic/config.json`,
    `${entrySidecarTlsDir(renderCtx)}/tls.crt`,
    `${entrySidecarTlsDir(renderCtx)}/tls.key`,
    ...entryTerminatorUnits(renderCtx, {}).map((u) => `/etc/systemd/system/${u}`),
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

  const rollback = async () => {
    try {
      await sshOk(
        opts.sshExec!,
        entryTarget,
        `${buildRollbackScript(stamp, entryBackupPaths, `${layout.backboneUnit}`, {
          createdPaths: entryBackupPaths,
          unitNames: entryUnits,
        })}
${buildStopDisableUnitsShell(entryTerminatorUnits(renderCtx, entryRendered))}
if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh entry; else systemctl restart ${shellQuote(layout.backboneUnit)} || true; fi
`,
        "entry rollback",
      );
    } catch {
      /* best-effort */
    }
    try {
      await sshOk(
        opts.sshExec!,
        exitTarget,
        `${buildRollbackScript(stamp, exitBackupPaths, `${renderCtx.exit.systemd.backboneXrayExit}`, {
          createdPaths: exitBackupPaths,
          unitNames: exitUnits,
        })}
if [ -f /docker/e2e-mode ]; then /docker/e2e-relay-activate.sh exit; else systemctl restart ${shellQuote(renderCtx.exit.systemd.backboneXrayExit)} || true; fi
`,
        "exit rollback",
      );
    } catch {
      /* best-effort */
    }
  };

  try {
    await sshOk(
      opts.sshExec,
      entryTarget,
      buildBackupScript(stamp, entryBackupPaths, entryUnits),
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
    await rollback();
    throw error;
  } finally {
    if (prevTiered === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prevTiered;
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
  const remoteEntryBackbone = await readRemoteText(
    opts.sshExec,
    opts.entryTarget,
    opts.layout.xrayConfigPath,
  );
  const remoteExitBackbone = await readRemoteText(
    opts.sshExec,
    opts.exitTarget,
    opts.layout.xrayExitConfigPath,
  );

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
`;
  await sshOk(opts.sshExec, opts.entryTarget, pinnedInstall, "entry pinned xray install");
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

  await opts.sftpUpload(connFromTarget(opts.entryTarget), uploadFilesFromRendered(entryUpload), opts.sshExec);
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
  const entryXrayCfg = `${entrySidecarsRoot(opts.renderCtx)}/xray/config.json`;
  if (entryUpload[entryXrayCfg]) {
    await sshOk(
      opts.sshExec,
      opts.entryTarget,
      xrayTest(entryXrayCfg),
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

  const restartedUnits: string[] = [];
  const terminatorUnits = entryTerminatorUnits(opts.renderCtx, entryUpload);
  const desiredExitBackbone = exitUpload[opts.layout.xrayExitConfigPath] ?? "";
  const exitBackboneChanged =
    remoteExitBackbone === null ||
    remoteExitBackbone.trim() !== desiredExitBackbone.trim();
  const desiredEntryBackbone = entryUpload[opts.layout.xrayConfigPath] ?? "";
  const entryBackboneChanged =
    remoteEntryBackbone === null ||
    remoteEntryBackbone.trim() !== desiredEntryBackbone.trim();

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
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    dockerAwareRestartScript("entry", entryRestart, terminatorUnits),
    "restart entry backbone and terminators",
  );
  restartedUnits.push(...entryRestart, ...terminatorUnits);

  const hy2Port = opts.config.allocatedPorts?.entry?.hy2?.port;
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    healthProbeScript({ mode: "early_terminate", ctx: opts.renderCtx, hy2Port }),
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

  await sshOk(
    opts.sshExec,
    opts.exitTarget,
    `systemctl stop ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true
systemctl disable ${shellQuote(opts.renderCtx.exit.systemd.exitChainGw)} 2>/dev/null || true
${dockerAwareRestartScript("exit", [opts.renderCtx.exit.systemd.backboneXrayExit], [])}`,
    "stop exit chain gateway",
  );
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    dockerAwareRestartScript("entry", [opts.layout.backboneUnit], []),
    "restart entry backbone after revert",
  );
  await sshOk(
    opts.sshExec,
    opts.entryTarget,
    healthProbeScript({ mode: "exit_only", ctx: opts.renderCtx, hy2Port: undefined }),
    "exit_only health probe",
  );

  return {
    mode: "exit_only",
    changed: true,
    restartedUnits: [opts.layout.backboneUnit, opts.renderCtx.exit.systemd.backboneXrayExit, ...terminatorUnits],
  };
}
