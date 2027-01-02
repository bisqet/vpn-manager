#!/usr/bin/env bun
/**
 * Enable stage-2 early_terminate on the harness pair via routing apply only.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { entryRoutingProfileIdForRelayPair, openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";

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
  process.env.RELAY_E2E_DOCKER_VISION = "1";
  process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
  process.env.VPN_SSH_ENABLED = "1";
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { pairId: number; subId: number };
  const cookie = readFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), "utf8").trim();
  const base = "http://127.0.0.1:3099/api";
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  process.env.DATABASE_PATH = dbPath;
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);

  const entryRoutingProfileId = entryRoutingProfileIdForRelayPair(db, state.pairId);
  if (entryRoutingProfileId === null) {
    throw new Error("enable-harness-early-terminate: no entry routing profile");
  }

  console.log(
    `enable-harness-early-terminate: profile ${entryRoutingProfileId} on pair ${state.pairId}`,
  );
  // e2e-proof.sh disables the harness subscriber before this step.
  const reenable = await fetch(`${base}/relay-pairs/${state.pairId}/subscribers/${state.subId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ disabled: false }),
  });
  const reenableText = await reenable.text();
  if (!reenable.ok) throw new Error(`re-enable harness subscriber: ${reenableText}`);

  const patch = await fetch(`${base}/routing/${entryRoutingProfileId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      terminationMode: "early_terminate",
      defaultAction: "use_chain",
      rules: [{ matchKind: "domain", matchValue: ".early-term-probe.test", action: "direct" }],
    }),
  });
  const patchText = await patch.text();
  if (!patch.ok) throw new Error(`patch early_terminate: ${patchText}`);

  const applyRouting = await fetch(`${base}/routing/${entryRoutingProfileId}/apply?sync=1`, {
    method: "POST",
    headers: { cookie },
  });
  const applyText = await applyRouting.text();
  if (!applyRouting.ok) throw new Error(`apply routing early_terminate: ${applyText}`);
  const applyJson = JSON.parse(applyText) as {
    entryTermination?: { restartedUnits?: string[]; mode?: string };
  };
  console.log(
    `enable-harness-early-terminate: restarted units: ${(applyJson.entryTermination?.restartedUnits ?? []).join(", ") || "(none)"}`,
  );

  const pairMeta = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(state.pairId);
  if (!pairMeta) throw new Error(`harness pair ${state.pairId} missing`);
  const pairConfig = relayPairConfigSchema.parse(JSON.parse(pairMeta.config_json));
  if (!pairConfig.allocatedPorts?.entry?.bb_chain_socks || !pairConfig.allocatedPorts?.exit?.bb_chain_gw) {
    throw new Error("enable-harness-early-terminate: chain gateway ports were not allocated after routing apply");
  }

  const entryHy2 = Bun.spawnSync([
    "docker",
    "exec",
    "relay-e2e-entry-1",
    "bash",
    "-lc",
    'find /opt/vpn-manager/sidecars -path "*/entry/hy2/config.yaml" | head -1',
  ]);
  if (!entryHy2.stdout.toString().trim()) {
    throw new Error("enable-harness-early-terminate: routing apply did not deploy entry hy2 sidecar");
  }

  console.log("enable-harness-early-terminate: routing apply noop check (second apply, no DB change)");
  const noopApply = await fetch(`${base}/routing/${entryRoutingProfileId}/apply?sync=1`, {
    method: "POST",
    headers: { cookie },
  });
  const noopText = await noopApply.text();
  if (!noopApply.ok) throw new Error(`routing noop apply: ${noopText}`);
  const noopJson = JSON.parse(noopText) as {
    entryTermination?: { restartedUnits?: string[]; changed?: boolean };
    reloadedUnits?: string[];
  };
  const entryRestarted = noopJson.entryTermination?.restartedUnits ?? [];
  if (entryRestarted.length > 0) {
    throw new Error(
      `routing noop apply restarted entry units: ${entryRestarted.join(", ")} (body: ${noopText})`,
    );
  }
  if (noopJson.entryTermination?.changed) {
    throw new Error(`routing noop apply reported entryTermination.changed=true (body: ${noopText})`);
  }
  const exitReloaded = noopJson.reloadedUnits ?? [];
  if (exitReloaded.length > 0) {
    throw new Error(`routing noop apply reloaded exit units: ${exitReloaded.join(", ")} (body: ${noopText})`);
  }

  console.log("enable-harness-early-terminate: ok");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
