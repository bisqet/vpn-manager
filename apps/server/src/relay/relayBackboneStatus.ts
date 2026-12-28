import type { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { backboneEventsPath, backboneStatePath } from "./relayRenderContext";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  computeBackboneChainStatus,
  parseBackboneEventsJsonl,
  type BackboneChainStatus,
  type BackboneWatchdogStateFile,
} from "./xrayTieredBackbone/backboneAvailability";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import type { RelayPairConfig } from "./types";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import type { BackboneAutoRegimeStatus } from "./xrayTieredBackbone/backboneAvailability";

const statusCache = new Map<number, { at: number; status: BackboneChainStatus }>();
const CACHE_MS = 45_000;

export async function fetchRelayBackboneChainStatus(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  force?: boolean;
}): Promise<BackboneChainStatus | null> {
  const row = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number; config_json: string }, [number]>(
      "SELECT entry_profile_id, exit_profile_id, config_json FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) return null;
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  if (!usesXrayTieredBackbone(config)) return null;

  if (!opts.force) {
    const hit = statusCache.get(opts.relayPairId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.status;
  }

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
    >("SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?")
    .get(row.entry_profile_id)!;
  const credential = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(opts.db, row.entry_profile_id, {
    host: p.host,
    port: p.ssh_port,
  });
  const entryTarget = buildProfileSshTarget(endpoint, {
    host: p.host,
    port: p.ssh_port,
    user: p.ssh_user,
    credential,
  });

  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config,
      })
    : undefined;
  const statePath = renderCtx ? backboneStatePath(renderCtx) : "/var/lib/vpn-backbone/state.json";
  const eventsPath = renderCtx ? backboneEventsPath(renderCtx) : "/var/lib/vpn-backbone/events.jsonl";

  const autoRegimePath = renderCtx ? `${renderCtx.entry.stateDir}/auto_regime.json` : "/var/lib/vpn-backbone/auto_regime.json";
  const script = `set -euo pipefail
state=''
events=''
regime=''
if [ -f '${statePath}' ]; then state=$(cat '${statePath}'); fi
if [ -f '${eventsPath}' ]; then events=$(tail -n 5000 '${eventsPath}'); fi
if [ -f '${autoRegimePath}' ]; then regime=$(cat '${autoRegimePath}'); fi
printf 'STATE_JSON_BEGIN\\n%s\\nSTATE_JSON_END\\n' "$state"
printf 'EVENTS_TEXT_BEGIN\\n%s\\nEVENTS_TEXT_END\\n' "$events"
printf 'REGIME_JSON_BEGIN\\n%s\\nREGIME_JSON_END\\n' "$regime"
`;

  const res = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
    remoteScript: script,
    timeoutMs: 45_000,
    stdoutLimit: 4 * 1024 * 1024,
  });

  const stateBlock = res.stdout.split("STATE_JSON_BEGIN\n")[1]?.split("\nSTATE_JSON_END")[0]?.trim() ?? "";
  const eventsBlock = res.stdout.split("EVENTS_TEXT_BEGIN\n")[1]?.split("\nEVENTS_TEXT_END")[0] ?? "";

  let state: BackboneWatchdogStateFile | null = null;
  if (stateBlock) {
    try {
      state = JSON.parse(stateBlock) as BackboneWatchdogStateFile;
    } catch {
      state = null;
    }
  }

  const regimeBlock = res.stdout.split("REGIME_JSON_BEGIN\n")[1]?.split("\nREGIME_JSON_END")[0]?.trim() ?? "";
  let autoRegime: BackboneAutoRegimeStatus | null = null;
  if (regimeBlock) {
    try {
      const parsed = JSON.parse(regimeBlock) as {
        regime?: string;
        free_clean_probe_streak?: number;
        latch_backoff_level?: number;
      };
      const level = Number(parsed.latch_backoff_level ?? 0);
      autoRegime = {
        regime: parsed.regime === "CENSORED_LATCHED" ? "CENSORED_LATCHED" : "FREE_PREFERRED",
        free_clean_probe_streak: Number(parsed.free_clean_probe_streak ?? 0),
        latch_backoff_level: level,
        suggest_pin_server_censored: level >= 2,
      };
    } catch {
      autoRegime = null;
    }
  }

  const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
    opts.db,
    row.entry_profile_id,
    row.exit_profile_id,
    config,
  );

  const status = computeBackboneChainStatus({
    events: parseBackboneEventsJsonl(eventsBlock),
    state,
    effectiveBackboneMode,
    autoRegime,
  });
  statusCache.set(opts.relayPairId, { at: Date.now(), status });
  return status;
}

/** Test helper: load fixtures from disk without SSH. */
export async function computeBackboneStatusFromFixtureDir(dir: string): Promise<BackboneChainStatus> {
  const stateRaw = await readFile(join(dir, "state.json"), "utf8").catch(() => "{}");
  const eventsRaw = await readFile(join(dir, "events.jsonl"), "utf8").catch(() => "");
  const state = JSON.parse(stateRaw) as BackboneWatchdogStateFile;
  return computeBackboneChainStatus({
    events: parseBackboneEventsJsonl(eventsRaw),
    state,
  });
}