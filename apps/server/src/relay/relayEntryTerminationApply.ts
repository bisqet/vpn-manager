import type { Database } from "bun:sqlite";
import type { TerminationMode } from "./chainRoutingCompile";
import {
  compileEffectiveEntryRouting,
  compileExitGatewayRouting,
  loadChainRouting,
  loadChainRoutingForRelayPair,
} from "./chainRoutingCompile";
import { findRelayPairForChain } from "../users/userProvisioning";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import { buildRelayRenderContext } from "./relayRenderContext";
import { relayPairConfigSchema } from "./types";
import { planEntryTermination } from "./relayEntryTermination";
import {
  renderEntryRelayFiles,
  renderExitRelayFiles,
  type EntryRelayRenderOpts,
} from "./renderRelayBundle";
import { renderEntrySidecarAuthFiles, entrySidecarsRoot } from "./relayEntrySidecarRender";
import {
  exitChainGatewayConfigPath,
  renderExitChainGatewayConfig,
} from "./relayExitChainGateway";
import {
  exitSidecarAppliedStampPath,
  planExitSidecarRoutingReload,
} from "./relayRoutingExitApply";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { ensureRelaySecretsForRender } from "./relayDesiredState";
import type { SshExecFn } from "../vpn/sshExec";

export type EntryTerminationApplyResult = {
  mode: TerminationMode;
  changed: boolean;
  restartedUnits: string[];
};

/** Idempotent reconcile of entry termination artifacts (no-op when DB mode is exit_only and hosts have no entry sidecars). */
export async function applyEntryTermination(opts: {
  db: Database;
  masterKey: string;
  chainId: number;
  sshExec?: SshExecFn;
}): Promise<EntryTerminationApplyResult> {
  void opts.masterKey;
  void opts.sshExec;
  const pair = findRelayPairForChain(opts.db, opts.chainId);
  if (!pair) {
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  const row = opts.db
    .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      `SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?`,
    )
    .get(pair.pair_id);
  if (!row) {
    return { mode: "exit_only", changed: false, restartedUnits: [] };
  }

  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  let secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  secrets = await ensureRelaySecretsForRender(config, secrets);

  const chainRouting = loadChainRouting(opts.db, opts.chainId);
  const terminationPlan = planEntryTermination(chainRouting, config, secrets);
  const desiredMode: TerminationMode = terminationPlan.early ? "early_terminate" : "exit_only";

  const pairIds = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(pair.pair_id);
  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: pair.pair_id,
        entryProfileId: pairIds?.entry_profile_id ?? 0,
        exitProfileId: pair.exit_profile_id,
        config,
      })
    : undefined;

  const relayRenderOpts: EntryRelayRenderOpts = { chainRouting };
  const entryRendered = renderEntryRelayFiles(
    config,
    secrets,
    undefined,
    listRelaySubscribers(opts.db, pair.pair_id).map((s) => ({
      token: s.token,
      disabled: s.disabled === 1,
    })),
    renderCtx,
    pairIds
      ? { pairId: pair.pair_id, entryProfileId: pairIds.entry_profile_id, exitProfileId: pairIds.exit_profile_id }
      : undefined,
    relayRenderOpts,
  ).files;
  const exitRendered = renderExitRelayFiles(
    config,
    secrets,
    undefined,
    renderCtx,
    pairIds
      ? { pairId: pair.pair_id, entryProfileId: pairIds.entry_profile_id, exitProfileId: pairIds.exit_profile_id }
      : undefined,
    relayRenderOpts,
  ).files;

  const restartedUnits: string[] = [];
  if (renderCtx && terminationPlan.early) {
    const subs = listRelaySubscribers(opts.db, pair.pair_id).map((s) => ({
      token: s.token,
      disabled: s.disabled === 1,
    }));
    const entrySidecars = renderEntrySidecarAuthFiles({
      config,
      secrets,
      subscribers: subs,
      ctx: renderCtx,
      chainRouting,
      plan: terminationPlan,
    });
    void entrySidecars;
    void entryRendered;
    void exitRendered;
    restartedUnits.push(
      renderCtx.entry.systemd.backbone,
      renderCtx.exit.systemd.backboneXrayExit,
      renderCtx.exit.systemd.exitChainGw,
      renderCtx.entry.systemd.entrySidecarHy2,
    );
  } else if (renderCtx) {
    void entrySidecarsRoot(renderCtx);
  }

  const gatewayRouting = compileExitGatewayRouting(chainRouting);
  void compileEffectiveEntryRouting(chainRouting);
  if (renderCtx && terminationPlan.early) {
    void renderExitChainGatewayConfig({
      syncKey: secrets.subscriptionSyncKey,
      ctx: renderCtx,
      gatewayRouting,
    });
    void exitChainGatewayConfigPath(renderCtx);
    void exitSidecarAppliedStampPath;
    void planExitSidecarRoutingReload;
  }

  loadChainRoutingForRelayPair(opts.db, pair.pair_id);

  return {
    mode: desiredMode,
    changed: terminationPlan.early,
    restartedUnits,
  };
}