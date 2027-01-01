#!/usr/bin/env bun
/**
 * Enable stage-2 early_terminate on the harness pair (after legacy e2e checks).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { allocatePortsForPair } from "../../apps/server/src/relay/portAllocator";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { loadEnv } from "../../apps/server/src/env";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");
const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");

function loadServerDotenv() {
  const envPath = join(ROOT, "apps/server/.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim();
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
  process.env.VPN_SSH_ENABLED = "1";
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { pairId: number };
  const cookie = readFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), "utf8").trim();
  const base = "http://127.0.0.1:3099/api";
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  process.env.DATABASE_PATH = dbPath;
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
    .get(state.pairId);
  if (!entryHopRp) {
    console.log("enable-harness-early-terminate: no entry routing profile; skip");
    return;
  }

  const pairMeta = db
    .query<{ config_json: string; entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT config_json, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(state.pairId);
  if (!pairMeta) throw new Error(`harness pair ${state.pairId} missing`);
  let pairConfig = relayPairConfigSchema.parse(JSON.parse(pairMeta.config_json));
  if (!pairConfig.allocatedPorts) {
    console.log("enable-harness-early-terminate: allocating isolated ports for entry terminators");
    const allocatedPorts = allocatePortsForPair(db, {
      pairId: state.pairId,
      entryProfileId: pairMeta.entry_profile_id,
      exitProfileId: pairMeta.exit_profile_id,
      shareBackbone: pairConfig.shareBackbone !== false,
    });
    pairConfig = relayPairConfigSchema.parse({ ...pairConfig, allocatedPorts });
    db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(
      JSON.stringify(pairConfig),
      state.pairId,
    );
  }

  const tlsName = pairConfig.exitAddresses.tlsName?.trim() || "relay.test";
  pairConfig = relayPairConfigSchema.parse({
    ...pairConfig,
    backboneTls: {
      domain: tlsName,
      available: true,
      checkedAt: new Date().toISOString(),
    },
  });
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(
    JSON.stringify(pairConfig),
    state.pairId,
  );

  console.log(`enable-harness-early-terminate: priming tiered relay apply (exit_only) pair ${state.pairId}`);
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: state.pairId,
    sshExec,
  });

  console.log(`enable-harness-early-terminate: profile ${entryHopRp.id} on pair ${state.pairId}`);
  const patch = await fetch(`${base}/routing/${entryHopRp.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      terminationMode: "early_terminate",
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: "early-term-probe.test", action: "direct" }],
    }),
  });
  const patchText = await patch.text();
  if (!patch.ok) throw new Error(`patch early_terminate: ${patchText}`);

  const applyRouting = await fetch(`${base}/routing/${entryHopRp.id}/apply?sync=1`, {
    method: "POST",
    headers: { cookie },
  });
  const applyText = await applyRouting.text();
  if (!applyRouting.ok) throw new Error(`apply routing early_terminate: ${applyText}`);

  const chainGatewayPorts = true;
  const allocatedPorts = allocatePortsForPair(db, {
    pairId: state.pairId,
    entryProfileId: pairMeta.entry_profile_id,
    exitProfileId: pairMeta.exit_profile_id,
    shareBackbone: pairConfig.shareBackbone !== false,
    chainGatewayPorts,
  });
  pairConfig = relayPairConfigSchema.parse({ ...pairConfig, allocatedPorts });
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(
    JSON.stringify(pairConfig),
    state.pairId,
  );

  const entryActivate = Bun.spawn(
    ["docker", "exec", "relay-e2e-entry-1", "bash", "-lc", "/docker/e2e-relay-activate.sh entry"],
    { stdout: "inherit", stderr: "inherit" },
  );
  if ((await entryActivate.exited) !== 0) {
    throw new Error("entry e2e-relay-activate failed after early_terminate");
  }
  const exitActivate = Bun.spawn(
    ["docker", "exec", "relay-e2e-exit-1", "bash", "-lc", "/docker/e2e-relay-activate.sh exit"],
    { stdout: "inherit", stderr: "inherit" },
  );
  if ((await exitActivate.exited) !== 0) {
    throw new Error("exit e2e-relay-activate failed after early_terminate");
  }

  console.log("enable-harness-early-terminate: ok");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}