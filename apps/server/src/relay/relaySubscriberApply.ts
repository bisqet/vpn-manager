import type { Database } from "bun:sqlite";
import type { RelayPairConfig } from "./types";
import { applyRelayPair } from "./relayApply";
import type { SshExecFn } from "../vpn/sshExec";
import type { RelaySubscriberMutation } from "./relaySubscriberDesired";
import { isRelayPairStopped } from "./relayPairStopGuards";

export function subscriberApplyBlockedReason(input: {
  config: RelayPairConfig;
  sshExec?: SshExecFn;
  exitPanelOperational: boolean;
  dockerE2e: boolean;
}): string | null {
  if (!input.sshExec) {
    return "SSH is not configured; subscriber changes cannot be deployed to relay hosts.";
  }
  const adoptedSubs = input.config.adoption?.skipExitSubsPipeline === true;
  if (adoptedSubs && !input.dockerE2e && !input.exitPanelOperational) {
    return "Adopted relay pairs need a working exit 3x-ui panel API to add or change subscribers safely.";
  }
  return null;
}

export async function applyRelayPairAfterSubscriberChange(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  mutation?: RelaySubscriberMutation;
}): Promise<{ backupStamp: string | null; noop?: boolean }> {
  const row = opts.db
    .query<{ apply_status: string }, [number]>("SELECT apply_status FROM relay_pairs WHERE id = ?")
    .get(opts.relayPairId);
  if (!row || row.apply_status !== "applied") {
    return { backupStamp: null, noop: true };
  }
  if (isRelayPairStopped(opts.db, opts.relayPairId)) {
    return { backupStamp: null, noop: true };
  }
  try {
    return await applyRelayPair({
      db: opts.db,
      masterKey: opts.masterKey,
      relayPairId: opts.relayPairId,
      sshExec: opts.sshExec,
      subscriberApply: { mutation: opts.mutation },
    });
  } catch (e) {
    if (e instanceof Error && e.message === "chain_stopped") {
      return { backupStamp: null, noop: true };
    }
    throw e;
  }
}
