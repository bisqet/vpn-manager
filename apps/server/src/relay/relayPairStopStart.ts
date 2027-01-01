import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { effectiveCdnSecrets } from "../cdnEndpoints/effective";
import { relayPairConfigSchema, type RelayPairConfig } from "./types";
import { applyRelayPairCore } from "./relayApply";
import { getHostSni443Front } from "./sni443/hostSni443Db";
import { reconcileEntryHostSni443Front } from "./sni443/sni443Reconcile";
import {
  stopPreconditionReason,
  countLegacyHostSharingPeers,
  countNonStoppedSharedBackbonePeers,
} from "./relayPairStopGuards";
import { withRelayPairMutationLock } from "./relayPairMutationLock";
import { resolveRelayStopPlan, type RelayStopPlan } from "./relayPairOwnedUnits";
import {
  buildCdnMarkerRemoveScript,
  buildCdnMarkerWriteScript,
  buildRecordUnitStatesScript,
  buildStartSideScript,
  buildStopEntryScript,
  buildStopExitScript,
  parseRecordedUnitStates,
} from "./relayPairStopShell";
import {
  cdnStopMarkerPath,
  listChainsSharingRelayPair,
} from "./relayPairStopShared";
import {
  parseStoppedUnitsJson,
  unitNamesFromSnapshot,
  type StoppedUnitsSnapshot,
  type StoppedUnitRecord,
} from "./relayPairStopTypes";
import {
  finalizeRelayApplyErrorMessage,
  formatRelayApplyPhaseError,
  type RelayApplyErrorRedactionContext,
} from "./relayApplyErrors";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";

export class RelayPairStopStartError extends Error {
  readonly code: string;
  readonly side?: "entry" | "exit";
  readonly unit?: string;

  constructor(message: string, opts?: { code?: string; side?: "entry" | "exit"; unit?: string }) {
    super(message);
    this.name = "RelayPairStopStartError";
    this.code = opts?.code ?? "stop_start_failed";
    this.side = opts?.side;
    this.unit = opts?.unit;
  }
}

type PairRow = {
  id: number;
  name: string;
  entry_profile_id: number;
  exit_profile_id: number;
  config_json: string;
  secrets_ciphertext: Uint8Array;
  secrets_nonce: Uint8Array;
  apply_status: string;
  last_apply_at: string | null;
  stopped_at: string | null;
  stopped_units_json: string | null;
};

async function profileTarget(db: Database, masterKey: Uint8Array, profileId: number) {
  const p = db
    .query<
      {
        label: string;
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
    )
    .get(profileId);
  if (!p) throw new RelayPairStopStartError("profile not found");
  const credential = await decryptSshCredential(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  return {
    label: p.label || p.host,
    target: buildProfileSshTarget(endpoint, {
      host: p.host,
      port: p.ssh_port,
      user: p.ssh_user,
      credential,
    }),
  };
}

function formatSshFailure(input: {
  side: "entry" | "exit";
  profileLabel: string;
  phaseTitle: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  redaction?: RelayApplyErrorRedactionContext;
}): string {
  return finalizeRelayApplyErrorMessage(
    formatRelayApplyPhaseError(input),
    input.redaction,
  );
}

async function runRemote(
  sshExec: SshExecFn,
  target: ReturnType<typeof buildProfileSshTarget>,
  script: string,
  timeoutMs = 180_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return execSshWithMgmtTunnelFallback(sshExec, target, { remoteScript: script, timeoutMs });
}

export function clearRelayPairStoppedState(db: Database, relayPairId: number): void {
  db.query(
    `UPDATE relay_pairs SET stopped_at = NULL, stopped_units_json = NULL, updated_at = datetime('now') WHERE id = ?`,
  ).run(relayPairId);
}

function persistStoppedSnapshot(db: Database, relayPairId: number, snapshot: StoppedUnitsSnapshot): void {
  db.query(
    `UPDATE relay_pairs SET stopped_units_json = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(JSON.stringify(snapshot), relayPairId);
}

export async function removeRelayPairCdnMarkerIfPresent(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<void> {
  try {
    const row = opts.db
      .query<{ exit_profile_id: number; stopped_units_json: string | null }, [number]>(
        "SELECT exit_profile_id, stopped_units_json FROM relay_pairs WHERE id = ?",
      )
      .get(opts.relayPairId);
    if (!row) return;
    const snap = parseStoppedUnitsJson(row.stopped_units_json);
    if (!snap?.cdnMarkerService) return;
    const exitConn = await profileTarget(opts.db, opts.masterKey, row.exit_profile_id);
    const result = await runRemote(
      opts.sshExec,
      exitConn.target,
      buildCdnMarkerRemoveScript(cdnStopMarkerPath(snap.cdnMarkerService)),
      60_000,
    );
    if (result.code !== 0) {
      console.warn(
        `relay pair ${opts.relayPairId}: CDN marker removal failed (exit ${result.code})`,
      );
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`relay pair ${opts.relayPairId}: CDN marker removal error: ${msg}`);
  }
}

async function recordSideUnits(
  opts: {
    sshExec: SshExecFn;
    redaction: RelayApplyErrorRedactionContext;
    units: string[];
  },
  conn: Awaited<ReturnType<typeof profileTarget>>,
  side: "entry" | "exit",
): Promise<StoppedUnitRecord[]> {
  const rec = await runRemote(opts.sshExec, conn.target, buildRecordUnitStatesScript(opts.units));
  if (rec.code !== 0) {
    throw new RelayPairStopStartError(
      formatSshFailure({
        side,
        profileLabel: conn.label,
        phaseTitle: "Record unit state",
        stdout: rec.stdout,
        stderr: rec.stderr,
        exitCode: rec.code,
        redaction: opts.redaction,
      }),
      { code: "record_failed", side },
    );
  }
  return parseRecordedUnitStates(rec.stdout);
}

async function stopSideUnits(
  opts: {
    sshExec: SshExecFn;
    redaction: RelayApplyErrorRedactionContext;
  },
  conn: Awaited<ReturnType<typeof profileTarget>>,
  side: "entry" | "exit",
  units: string[],
): Promise<void> {
  const script = side === "entry" ? buildStopEntryScript(units) : buildStopExitScript(units);
  const result = await runRemote(opts.sshExec, conn.target, script);
  if (result.code !== 0) {
    const unit = /unit still active: (.+)/.exec(result.stderr)?.[1]?.trim();
    throw new RelayPairStopStartError(
      formatSshFailure({
        side,
        profileLabel: conn.label,
        phaseTitle: "Stop relay units",
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.code,
        redaction: opts.redaction,
      }),
      { code: "stop_failed", side, unit },
    );
  }
}

async function buildStopPlanForPair(
  db: Database,
  row: PairRow,
  config: RelayPairConfig,
  secrets: ReturnType<typeof effectiveCdnSecrets>,
): Promise<RelayStopPlan> {
  const preserveSharedBackbone =
    (config.shareBackbone ?? true) &&
    countNonStoppedSharedBackbonePeers(
      db,
      row.id,
      row.entry_profile_id,
      row.exit_profile_id,
    ) > 0;
  return resolveRelayStopPlan({
    db,
    pairId: row.id,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
    secrets,
    preserveSharedBackbone,
  });
}

export async function stopRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<{ warnings: string[]; sharedChains: string[]; stopIncomplete: boolean }> {
  return withRelayPairMutationLock(opts.relayPairId, async () => {
    const row = opts.db.query<PairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(opts.relayPairId);
    if (!row) throw new RelayPairStopStartError("relay pair not found", { code: "not_found" });

    const existingSnapshot = parseStoppedUnitsJson(row.stopped_units_json);
    if (row.stopped_at && existingSnapshot?.complete) {
      return {
        warnings: [],
        sharedChains: listChainsSharingRelayPair(
          opts.db,
          row.id,
          row.entry_profile_id,
          row.exit_profile_id,
        ),
        stopIncomplete: false,
      };
    }

    const block = stopPreconditionReason({
      applyStatus: row.apply_status,
      lastApplyAt: row.last_apply_at,
    });
    const isIncompleteRetry =
      row.stopped_at != null && existingSnapshot != null && !existingSnapshot.complete;
    if (block === "applying" || block === "tearing_down" || block === "removed") {
      throw new RelayPairStopStartError(`cannot stop relay pair (${block})`, { code: block });
    }
    if (block && !isIncompleteRetry) {
      throw new RelayPairStopStartError(`cannot stop relay pair (${block})`, { code: block });
    }

    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const secrets = effectiveCdnSecrets(
      opts.db,
      config,
      await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce),
    );
    const redaction: RelayApplyErrorRedactionContext = { secrets };

    if (countLegacyHostSharingPeers(opts.db, row.id, row.entry_profile_id, row.exit_profile_id, config) > 0) {
      throw new RelayPairStopStartError(
        "another legacy relay pair shares this entry or exit host; stop is not supported",
        { code: "legacy_shared_host" },
      );
    }

    const plan = await buildStopPlanForPair(opts.db, row, config, secrets);
    const warnings = [...plan.warnings];

    const isRetry = isIncompleteRetry;

    for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
      await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
    }

    const entryConn = await profileTarget(opts.db, opts.masterKey, row.entry_profile_id);
    const exitConn = await profileTarget(opts.db, opts.masterKey, row.exit_profile_id);

    let snapshot: StoppedUnitsSnapshot;
    if (isRetry && existingSnapshot) {
      snapshot = existingSnapshot;
    } else {
      const entryUnits = plan.entry;
      const exitUnits = plan.exit;
      const entryRecords = await recordSideUnits(
        { sshExec: opts.sshExec, redaction, units: entryUnits },
        entryConn,
        "entry",
      );
      const exitRecords = await recordSideUnits(
        { sshExec: opts.sshExec, redaction, units: exitUnits },
        exitConn,
        "exit",
      );
      snapshot = {
        entry: entryRecords,
        exit: exitRecords,
        complete: false,
        cdnMarkerService: plan.cdnMarkerService,
      };
      const stoppedAt = row.stopped_at ?? new Date().toISOString();
      opts.db
        .query(
          `UPDATE relay_pairs SET stopped_at = ?, stopped_units_json = ?, updated_at = datetime('now') WHERE id = ?`,
        )
        .run(stoppedAt, JSON.stringify(snapshot), row.id);
    }

    const entryStopList = unitNamesFromSnapshot(snapshot, "entry");
    const exitStopList = unitNamesFromSnapshot(snapshot, "exit");

    await stopSideUnits({ sshExec: opts.sshExec, redaction }, entryConn, "entry", entryStopList);

    if (snapshot.cdnMarkerService) {
      const markerWrite = await runRemote(
        opts.sshExec,
        exitConn.target,
        buildCdnMarkerWriteScript(cdnStopMarkerPath(snapshot.cdnMarkerService)),
        60_000,
      );
      if (markerWrite.code !== 0) {
        throw new RelayPairStopStartError(
          formatSshFailure({
            side: "exit",
            profileLabel: exitConn.label,
            phaseTitle: "Write CDN stop marker",
            stdout: markerWrite.stdout,
            stderr: markerWrite.stderr,
            exitCode: markerWrite.code,
            redaction,
          }),
          { code: "marker_failed", side: "exit" },
        );
      }
    }

    await stopSideUnits({ sshExec: opts.sshExec, redaction }, exitConn, "exit", exitStopList);

    snapshot = { ...snapshot, complete: true };
    persistStoppedSnapshot(opts.db, row.id, snapshot);

    if (config.sni443?.enabled || getHostSni443Front(opts.db, row.entry_profile_id)?.enabled) {
      const stamp = `stop-${row.id}-${Date.now()}`;
      const sniFront = await reconcileEntryHostSni443Front({
        db: opts.db,
        masterKey: opts.masterKey,
        entryProfileId: row.entry_profile_id,
        sshExec: opts.sshExec,
        stamp,
      });
      if (!sniFront.ok) {
        warnings.push(`sni443 front reconcile after stop: ${sniFront.error}`);
      }
    }

    return {
      warnings,
      sharedChains: listChainsSharingRelayPair(
        opts.db,
        row.id,
        row.entry_profile_id,
        row.exit_profile_id,
      ),
      stopIncomplete: false,
    };
  });
}

function uniqueStopUnitNames(units: string[]): string[] {
  return [...new Set(units)];
}

async function mergeSnapshotWithProbedPlanUnits(opts: {
  snapshot: StoppedUnitsSnapshot;
  plan: RelayStopPlan;
  sshExec: SshExecFn;
  redaction: RelayApplyErrorRedactionContext;
  entryConn: Awaited<ReturnType<typeof profileTarget>>;
  exitConn: Awaited<ReturnType<typeof profileTarget>>;
}): Promise<{
  snapshot: StoppedUnitsSnapshot;
  entryProbeFailed: boolean;
  exitProbeFailed: boolean;
}> {
  const entryKnown = new Set(opts.snapshot.entry.map((r) => r.unit));
  const exitKnown = new Set(opts.snapshot.exit.map((r) => r.unit));
  const newEntryUnits = opts.plan.entry.filter((u) => !entryKnown.has(u));
  const newExitUnits = opts.plan.exit.filter((u) => !exitKnown.has(u));

  let entry = [...opts.snapshot.entry];
  let exit = [...opts.snapshot.exit];
  let entryProbeFailed = false;
  let exitProbeFailed = false;

  if (newEntryUnits.length > 0) {
    try {
      const records = await recordSideUnits(
        { sshExec: opts.sshExec, redaction: opts.redaction, units: newEntryUnits },
        opts.entryConn,
        "entry",
      );
      for (const r of records) {
        entry.push({ unit: r.unit, enabled: true, active: true });
      }
    } catch {
      entryProbeFailed = true;
    }
  }

  if (newExitUnits.length > 0) {
    try {
      const records = await recordSideUnits(
        { sshExec: opts.sshExec, redaction: opts.redaction, units: newExitUnits },
        opts.exitConn,
        "exit",
      );
      for (const r of records) {
        exit.push({ unit: r.unit, enabled: true, active: true });
      }
    } catch {
      exitProbeFailed = true;
    }
  }

  return {
    snapshot: { ...opts.snapshot, entry, exit },
    entryProbeFailed,
    exitProbeFailed,
  };
}

async function restopAfterFailedStart(opts: {
  db: Database;
  masterKey: Uint8Array;
  row: PairRow;
  sshExec: SshExecFn;
  snapshot: StoppedUnitsSnapshot;
  redaction: RelayApplyErrorRedactionContext;
  entryConn: Awaited<ReturnType<typeof profileTarget>>;
  exitConn: Awaited<ReturnType<typeof profileTarget>>;
}): Promise<string | null> {
  let restopError: string | null = null;
  try {
    const freshRow = opts.db.query<PairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(opts.row.id);
    if (!freshRow) return "relay pair missing during re-stop";
    const config = relayPairConfigSchema.parse(JSON.parse(freshRow.config_json));
    const secrets = effectiveCdnSecrets(
      opts.db,
      config,
      await decryptRelaySecrets(opts.masterKey, freshRow.secrets_ciphertext, freshRow.secrets_nonce),
    );
    const plan = await buildStopPlanForPair(opts.db, freshRow, config, secrets);
    const probed = await mergeSnapshotWithProbedPlanUnits({
      snapshot: opts.snapshot,
      plan,
      sshExec: opts.sshExec,
      redaction: opts.redaction,
      entryConn: opts.entryConn,
      exitConn: opts.exitConn,
    });
    const mergedSnapshot = probed.snapshot;
    const markerService = mergedSnapshot.cdnMarkerService ?? plan.cdnMarkerService;
    const entryStopUnits = uniqueStopUnitNames([
      ...unitNamesFromSnapshot(mergedSnapshot, "entry"),
      ...plan.entry,
    ]);
    const exitStopUnits = uniqueStopUnitNames([
      ...unitNamesFromSnapshot(mergedSnapshot, "exit"),
      ...plan.exit,
    ]);

    try {
      await stopSideUnits(
        { sshExec: opts.sshExec, redaction: opts.redaction },
        opts.entryConn,
        "entry",
        entryStopUnits,
      );
    } catch (e) {
      restopError = e instanceof Error ? e.message : String(e);
    }

    if (markerService) {
      try {
        const markerWrite = await runRemote(
          opts.sshExec,
          opts.exitConn.target,
          buildCdnMarkerWriteScript(cdnStopMarkerPath(markerService)),
          60_000,
        );
        if (markerWrite.code !== 0) {
          const msg = "CDN marker rewrite failed after failed start";
          restopError = restopError ? `${restopError}; ${msg}` : msg;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "CDN marker rewrite failed after failed start";
        restopError = restopError ? `${restopError}; ${msg}` : msg;
      }
    }

    try {
      await stopSideUnits(
        { sshExec: opts.sshExec, redaction: opts.redaction },
        opts.exitConn,
        "exit",
        exitStopUnits,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      restopError = restopError ? `${restopError}; ${msg}` : msg;
    }

    const incomplete: StoppedUnitsSnapshot = {
      ...mergedSnapshot,
      complete:
        restopError == null && !probed.entryProbeFailed && !probed.exitProbeFailed,
      cdnMarkerService: markerService,
    };
    persistStoppedSnapshot(opts.db, opts.row.id, incomplete);
    if (!opts.row.stopped_at) {
      opts.db
        .query(`UPDATE relay_pairs SET stopped_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
        .run(opts.row.id);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    persistStoppedSnapshot(opts.db, opts.row.id, { ...opts.snapshot, complete: false });
    return msg;
  }
  return restopError;
}

export async function startRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<{ warnings: string[] }> {
  return withRelayPairMutationLock(opts.relayPairId, async () => {
    const row = opts.db.query<PairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(opts.relayPairId);
    if (!row) throw new RelayPairStopStartError("relay pair not found", { code: "not_found" });

    const busy = stopPreconditionReason({
      applyStatus: row.apply_status,
      lastApplyAt: row.last_apply_at,
    });
    if (busy === "applying" || busy === "tearing_down" || busy === "removed") {
      throw new RelayPairStopStartError(`cannot start relay pair (${busy})`, { code: busy });
    }
    if (!row.stopped_at) {
      return { warnings: [] };
    }

    const snapshot = parseStoppedUnitsJson(row.stopped_units_json);

    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const secrets = effectiveCdnSecrets(
      opts.db,
      config,
      await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce),
    );
    const redaction: RelayApplyErrorRedactionContext = { secrets };

    for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
      await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
    }

    const exitConn = await profileTarget(opts.db, opts.masterKey, row.exit_profile_id);
    const entryConn = await profileTarget(opts.db, opts.masterKey, row.entry_profile_id);

  const runApply = async () => {
      await applyRelayPairCore({
        db: opts.db,
        masterKey: opts.masterKey,
        relayPairId: opts.relayPairId,
        sshExec: opts.sshExec,
        force: true,
        allowStopped: true,
      });
      opts.db
        .query(
          `UPDATE relay_pairs SET apply_status = 'applied', last_apply_error = NULL, last_apply_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
        )
        .run(opts.relayPairId);
      clearRelayPairStoppedState(opts.db, opts.relayPairId);
    };

    const emptySnapshot: StoppedUnitsSnapshot = {
      entry: [],
      exit: [],
      complete: false,
      cdnMarkerService: null,
    };

    if (!snapshot) {
      try {
        await runApply();
        return { warnings: [] };
      } catch (e) {
        await restopAfterFailedStart({
          db: opts.db,
          masterKey: opts.masterKey,
          row,
          sshExec: opts.sshExec,
          snapshot: emptySnapshot,
          redaction,
          entryConn,
          exitConn,
        });
        throw e;
      }
    }

    try {
      if (snapshot.cdnMarkerService) {
        const markerRemove = await runRemote(
          opts.sshExec,
          exitConn.target,
          buildCdnMarkerRemoveScript(cdnStopMarkerPath(snapshot.cdnMarkerService)),
          60_000,
        );
        if (markerRemove.code !== 0) {
          throw new RelayPairStopStartError(
            formatSshFailure({
              side: "exit",
              profileLabel: exitConn.label,
              phaseTitle: "Remove CDN stop marker",
              stdout: markerRemove.stdout,
              stderr: markerRemove.stderr,
              exitCode: markerRemove.code,
              redaction,
            }),
            { code: "marker_failed", side: "exit" },
          );
        }
      }

      const exitStart = await runRemote(
        opts.sshExec,
        exitConn.target,
        buildStartSideScript(snapshot.exit),
      );
      if (exitStart.code !== 0) {
        throw new RelayPairStopStartError(
          formatSshFailure({
            side: "exit",
            profileLabel: exitConn.label,
            phaseTitle: "Start relay units",
            stdout: exitStart.stdout,
            stderr: exitStart.stderr,
            exitCode: exitStart.code,
            redaction,
          }),
          { code: "start_failed", side: "exit" },
        );
      }

      const entryStart = await runRemote(
        opts.sshExec,
        entryConn.target,
        buildStartSideScript(snapshot.entry),
      );
      if (entryStart.code !== 0) {
        throw new RelayPairStopStartError(
          formatSshFailure({
            side: "entry",
            profileLabel: entryConn.label,
            phaseTitle: "Start relay units",
            stdout: entryStart.stdout,
            stderr: entryStart.stderr,
            exitCode: entryStart.code,
            redaction,
          }),
          { code: "start_failed", side: "entry" },
        );
      }

      await runApply();
      return { warnings: [] };
    } catch (e) {
      const restopMsg = await restopAfterFailedStart({
        db: opts.db,
        masterKey: opts.masterKey,
        row,
        sshExec: opts.sshExec,
        snapshot,
        redaction,
        entryConn,
        exitConn,
      });
      if (restopMsg) {
        const base = e instanceof Error ? e.message : String(e);
        throw new RelayPairStopStartError(`${base} (re-stop: ${restopMsg})`, {
          code: e instanceof RelayPairStopStartError ? e.code : "start_failed",
        });
      }
      throw e;
    }
  });
}