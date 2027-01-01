#!/usr/bin/env bun
/**
 * Revert harness pair to exit_only via routing apply and prove entry sidecars are gone.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";

const ROOT = join(import.meta.dir, "../..");
const docker = process.env.DOCKER ?? "docker";

function sh(cmd: string): string {
  return Bun.spawnSync(["bash", "-lc", cmd], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
}

async function main() {
  const envPath = join(ROOT, "apps/server/.env");
  if (existsSync(envPath)) {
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
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  const state = JSON.parse(
    readFileSync(join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json"), "utf8"),
  ) as { pairId: number };
  const cookie = readFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), "utf8").trim();
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  process.env.DATABASE_PATH = dbPath;
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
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
  if (!entryHopRp) throw new Error("revert-harness-early-terminate: no entry routing profile");

  const patch = await fetch(`http://127.0.0.1:3099/api/routing/${entryHopRp.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ terminationMode: "exit_only", defaultAction: "use_chain", rules: [] }),
  });
  if (!patch.ok) throw new Error(`patch exit_only: ${await patch.text()}`);

  const applyRouting = await fetch(`http://127.0.0.1:3099/api/routing/${entryHopRp.id}/apply?sync=1`, {
    method: "POST",
    headers: { cookie },
  });
  const applyText = await applyRouting.text();
  if (!applyRouting.ok) throw new Error(`apply routing exit_only: ${applyText}`);
  const applyJson = JSON.parse(applyText) as { entryTermination?: { restartedUnits?: string[] } };
  console.log(
    `revert-harness-early-terminate: restarted units: ${(applyJson.entryTermination?.restartedUnits ?? []).join(", ") || "(none)"}`,
  );

  const leftover = sh(
    `${docker} exec relay-e2e-entry-1 bash -lc 'find /opt/vpn-manager/sidecars -path "*/entry/hy2/config.yaml" 2>/dev/null | head -1'`,
  );
  if (leftover) {
    throw new Error(`revert-harness-early-terminate: entry hy2 config still present: ${leftover}`);
  }
  const hy2Proc = sh(
    `${docker} exec relay-e2e-entry-1 bash -lc 'pgrep -af "hysteria server" 2>/dev/null | grep -F entry/hy2 || true'`,
  );
  if (hy2Proc.includes("entry/hy2")) {
    throw new Error("revert-harness-early-terminate: entry hysteria still running");
  }
  const ladder = sh(
    `${docker} exec relay-e2e-entry-1 bash -lc 'cat "$(find /etc/vpn-relay -name backbone-ladder.json | head -1)"'`,
  );
  if (!ladder.includes("fwd-hy2")) {
    throw new Error("revert-harness-early-terminate: backbone forwards were not restored");
  }
  console.log("revert-harness-early-terminate: ok");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
