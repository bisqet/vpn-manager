import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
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
import {
  stopPreconditionReason,
  countLegacyHostSharingPeers,
  countNonStoppedSharedBackbonePeers,
} from "./relayPairStopGuards";
import { withRelayPairMutationLock } from "./relayPairMutationLock";
import { resolveRelayStopCandidateUnits } from "./relayPairOwnedUnits";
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
  cdnServiceInUseByOthers,
  cdnStopMarkerPath,
  listChainsSharingRelayPair,
} from "./relayPairStopShared";
import {
  parseStoppedUnitsJson,
  type StoppedUnitsSnapshot,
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
  const password = await decryptVpnPassword(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  return {
    label: p.label || p.host,
    target: buildProfileSshTarget(endpoint, {
      host: p.host,
      port: p.ssh_port,
      user: p.ssh_user,
      password,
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

export async function stopRelayPair(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}): Promise<{ warnings: string[]; sharedChains: string[] }> {
  return withRelayPairMutationLock(opts.relayPairId, async () => {
    const row = opts.db.query<PairRow, [number]>("SELECT * FROM relay_pairs WHERE id = ?").get(opts.relayPairId);
    if (!row) throw new RelayPairStopStartError("relay pair not found", { code: "not_found" });

    if (row.stopped_at) {
      return {
        warnings: [],
        sharedChains: listChainsSharingRelayPair(
          opts.db,
          row.id,
          row.entry_profile_id,
          row.exit_profile_id,
        ),
      };
    }

    const block = stopPreconditionReason({
      applyStatus: row.apply_status,
      lastApplyAt: row.last_apply_at,
    });
    if (block) {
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

    const warnings: string[] = [];
    const preserveSharedBackbone =
      (config.shareBackbone ?? true) &&
      countNonStoppedSharedBackbonePeers(
        opts.db,
        row.id,
        row.entry_profile_id,
        row.exit_profile_id,
      ) > 0;
    if (preserveSharedBackbone) {
      warnings.push(
        "Another chain still shares the backbone on this link; shared backbone units were left running.",
      );
    }

    let stopCdnService = true;
    let cdnServiceName: string | null = null;
  const cdnNameFromConfig = config.cdnFallback?.serviceName?.trim();
    if (cdnNameFromConfig) {
      cdnServiceName = cdnNameFromConfig;
      if (
        cdnServiceInUseByOthers(opts.db, {
          relayPairId: row.id,
          exitProfileId: row.exit_profile_id,
          serviceName: cdnNameFromConfig,
        })
      ) {
        stopCdnService = false;
        warnings.push(
          `CDN service ${cdnNameFromConfig}.service is shared; it was left running for other chains.`,
        );
      }
    }

    const candidates = resolveRelayStopCandidateUnits({
      pairId: row.id,
      entryProfileId: row.entry_profile_id,
      exitProfileId: row.exit_profile_id,
      config,
      secrets,
      preserveSharedBackbone,
      stopCdnService,
    });
    cdnServiceName = cdnServiceName ?? candidates.cdnServiceName;

    const existingSnapshot = parseStoppedUnitsJson(row.stopped_units_json);
    const isRetry = row.stopped_at != null && existingSnapshot != null;

    for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
      await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
    }

    const entryConn = await profileTarget(opts.db, opts.masterKey, row.entry_profile_id);
    const exitConn = await profileTarget(opts.db, opts.masterKey, row.exit_profile_id);

    let snapshot: StoppedUnitsSnapshot;
    if (isRetry) {
      snapshot = existingSnapshot;
    } else {
      const entryRec = await runRemote(
        opts.sshExec,
        entryConn.target,
        buildRecordUnitStatesScript(candidates.entry),
      );
      if (entryRec.code !== 0) {
        throw new RelayPairStopStartError(
          formatSshFailure({
            side: "entry",
            profileLabel: entryConn.label,
            phaseTitle: "Record unit state",
            stdout: entryRec.stdout,
            stderr: entryRec.stderr,
            exitCode: entryRec.code,
            redaction,
          }),
          { code: "record_failed", side: "entry" },
        );
      }
      const exitRec = await runRemote(
        opts.sshExec,
        exitConn.target,
        buildRecordUnitStatesScript(candidates.exit),
      );
      if (exitRec.code !== 0) {
        throw new RelayPairStopStartError(
          formatSshFailure({
            side: "exit",
            profileLabel: exitConn.label,
            phaseTitle: "Record unit state",
            stdout: exitRec.stdout,
            stderr: exitRec.stderr,
            exitCode: exitRec.code,
            redaction,
          }),
          { code: "record_failed", side: "exit" },
        );
      }
      snapshot = {
        entry: parseRecordedUnitStates(entryRec.stdout),
        exit: parseRecordedUnitStates(exitRec.stdout),
      };
      const stoppedAt = new Date().toISOString();
      opts.db
        .query(
          `UPDATE relay_pairs SET stopped_at = ?, stopped_units_json = ?, updated_at = datetime('now') WHERE id = ?`,
        )
        .run(stoppedAt, JSON.stringify(snapshot), row.id);
    }

    const entryStop = await runRemote(
      opts.sshExec,
      entryConn.target,
      buildStopEntryScript(candidates.entry),
    );
    if (entryStop.code !== 0) {
      const unit = /unit still active: (.+)/.exec(entryStop.stderr)?.[1]?.trim();
      throw new RelayPairStopStartError(
        formatSshFailure({
          side: "entry",
          profileLabel: entryConn.label,
          phaseTitle: "Stop relay units",
          stdout: entryStop.stdout,
          stderr: entryStop.stderr,
          exitCode: entryStop.code,
          redaction,
        }),
        { code: "stop_failed", side: "entry", unit },
      );
    }

    const exitStop = await runRemote(
      opts.sshExec,
      exitConn.target,
      buildStopExitScript(candidates.exit),
    );
    if (exitStop.code !== 0) {
      const unit = /unit still active: (.+)/.exec(exitStop.stderr)?.[1]?.trim();
      throw new RelayPairStopStartError(
        formatSshFailure({
          side: "exit",
          profileLabel: exitConn.label,
          phaseTitle: "Stop relay units",
          stdout: exitStop.stdout,
          stderr: exitStop.stderr,
          exitCode: exitStop.code,
          redaction,
        }),
        { code: "stop_failed", side: "exit", unit },
      );
    }

    if (cdnServiceName && stopCdnService) {
      const marker = cdnStopMarkerPath(cdnServiceName);
      await runRemote(opts.sshExec, exitConn.target, buildCdnMarkerWriteScript(marker), 60_000);
    }

    return {
      warnings,
      sharedChains: listChainsSharingRelayPair(
        opts.db,
        row.id,
        row.entry_profile_id,
        row.exit_profile_id,
      ),
    };
  });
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
    if (!snapshot) {
      throw new RelayPairStopStartError("stopped unit snapshot missing", { code: "invalid_state" });
    }

    const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
    const secrets = effectiveCdnSecrets(
      opts.db,
      config,
      await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce),
    );
    const redaction: RelayApplyErrorRedactionContext = { secrets };
    const cdnServiceName = config.cdnFallback?.serviceName?.trim() || null;

    for (const profileId of new Set([row.entry_profile_id, row.exit_profile_id])) {
      await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, profileId);
    }

    const exitConn = await profileTarget(opts.db, opts.masterKey, row.exit_profile_id);
    const entryConn = await profileTarget(opts.db, opts.masterKey, row.entry_profile_id);

    try {
      if (cdnServiceName) {
        await runRemote(
          opts.sshExec,
          exitConn.target,
          buildCdnMarkerRemoveScript(cdnStopMarkerPath(cdnServiceName)),
          60_000,
        );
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

      clearRelayPairStoppedState(opts.db, row.id);

      await applyRelayPairCore({
        db: opts.db,
        masterKey: opts.masterKey,
        relayPairId: opts.relayPairId,
        sshExec: opts.sshExec,
        force: true,
      });
      return { warnings: [] };
    } catch (e) {
      try {
        const candidates = resolveRelayStopCandidateUnits({
          pairId: row.id,
          entryProfileId: row.entry_profile_id,
          exitProfileId: row.exit_profile_id,
          config,
          secrets,
          preserveSharedBackbone: false,
          stopCdnService: true,
        });
        await runRemote(opts.sshExec, exitConn.target, buildStopExitScript(candidates.exit));
        await runRemote(opts.sshExec, entryConn.target, buildStopEntryScript(candidates.entry));
        if (cdnServiceName) {
          await runRemote(
            opts.sshExec,
            exitConn.target,
            buildCdnMarkerWriteScript(cdnStopMarkerPath(cdnServiceName)),
            60_000,
          );
        }
      } catch {
        /* best-effort re-stop */
      }
      if (!opts.db.query<{ stopped_at: string | null }, [number]>("SELECT stopped_at FROM relay_pairs WHERE id = ?").get(row.id)?.stopped_at) {
        opts.db
          .query(`UPDATE relay_pairs SET stopped_at = COALESCE(stopped_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`)
          .run(row.id);
      }
      throw e;
    }
  });
}