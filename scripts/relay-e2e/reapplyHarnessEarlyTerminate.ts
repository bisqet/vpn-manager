/**
 * Re-sync stage-2 entry termination on the docker harness pair after multi-chain
 * re-applies relay pair files without re-running routing apply.
 */
import { join } from "node:path";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { loadEnv } from "../../apps/server/src/env";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");

export async function reapplyHarnessEarlyTerminate(opts: {
  pairId: number;
  apiBase: string;
  cookie: string;
}): Promise<boolean> {
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  const sshExec = buildSshExecUsingSpawn();

  const entryHopRp = db
    .query<{ id: number }, [number]>(
      `SELECT rp.id
       FROM routing_profiles rp
       JOIN chain_hops ch ON ch.id = rp.chain_hop_id AND ch.position = 0
       WHERE ch.chain_id IN (
         SELECT h0.chain_id FROM chain_hops h0
         JOIN relay_pairs p ON p.id = ?
         WHERE h0.vpn_profile_id = p.entry_profile_id AND h0.position = 0
         LIMIT 1
       )
       LIMIT 1`,
    )
    .get(opts.pairId);
  if (!entryHopRp) return false;

  const modeRow = db
    .query<{ termination_mode: string }, [number]>(
      "SELECT termination_mode FROM routing_profiles WHERE id = ?",
    )
    .get(entryHopRp.id);
  if (modeRow?.termination_mode !== "early_terminate") return false;

  console.log(
    `reapplyHarnessEarlyTerminate: syncing routing profile ${entryHopRp.id} (early_terminate) on pair ${opts.pairId}`,
  );
  const applyRouting = await fetch(`${opts.apiBase}/routing/${entryHopRp.id}/apply?sync=1`, {
    method: "POST",
    headers: { cookie: opts.cookie },
  });
  const applyText = await applyRouting.text();
  if (!applyRouting.ok) {
    throw new Error(`routing apply early_terminate: ${applyText}`);
  }

  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: opts.pairId,
    sshExec,
  });
  return true;
}