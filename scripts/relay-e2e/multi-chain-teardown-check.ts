#!/usr/bin/env bun
/**
 * Multi-chain docker e2e: two pairs sharing the same entry host, tear down pair 2, pair 1 stays healthy.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { loadEnv } from "../../apps/server/src/env";
import { generateRelayPairSecrets } from "../../apps/server/src/relay/keys";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { encryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { buildChainTeardownScript, pairTeardownScope } from "../../apps/server/src/relay/relayTeardown";
import { allocatePortsForPair, releasePortsForPair } from "../../apps/server/src/relay/portAllocator";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { E2E_DOCKER_SSH_CREDENTIAL } from "./e2eSsh";
import { e2eRelayConfig } from "./render-fixtures";
import { reapplyHarnessEarlyTerminate } from "./reapplyHarnessEarlyTerminate";

const ROOT = join(import.meta.dir, "../..");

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

const ENTRY_SSH = { host: "127.0.0.1", port: 10022 };
const EXIT_SSH = { host: "127.0.0.1", port: 10023 };
const sshExec = buildSshExecUsingSpawn();

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Same rule as scripts/relay-e2e/docker/e2e-test.sh `entry_marker_url`. */
async function resolveEntryMarkerUrl(): Promise<string> {
  const res = await sshExec({
    host: ENTRY_SSH.host,
    port: ENTRY_SSH.port,
    user: "root",
    credential: E2E_DOCKER_SSH_CREDENTIAL,
    remoteScript: `if test -f /etc/vpn-relay/fast.json 2>/dev/null; then
  echo "http://10.67.67.1:18880/"
else
  echo "http://172.30.0.10:18880/"
fi`,
    timeoutMs: 30_000,
  });
  if (res.code !== 0) {
    throw new Error(`resolve entry marker url failed: ${res.stderr || res.stdout}`);
  }
  const url = res.stdout.trim();
  if (!url.startsWith("http")) {
    throw new Error(`invalid entry marker url: ${JSON.stringify(url)}`);
  }
  return url;
}

/** Probe pair-1 entry marker HTTP from exit, matching e2e-test.sh `wait_stack` / RU marker checks. */
function markerProbeScript(entryUrl: string): string {
  const urlQ = shellQuote(entryUrl);
  return `ping -c1 -W1 172.30.0.10 >/dev/null 2>&1 || exit 1
curl -fsS --max-time 12 ${urlQ} >/dev/null && echo OK_MARKER`;
}

async function waitForMarker(label: string, entryUrl: string, attempts = 120) {
  const script = markerProbeScript(entryUrl);
  for (let i = 0; i < attempts; i++) {
    const res = await sshExec({
      host: EXIT_SSH.host,
      port: EXIT_SSH.port,
      user: "root",
      credential: E2E_DOCKER_SSH_CREDENTIAL,
      remoteScript: script,
      timeoutMs: 30_000,
    });
    if (res.code === 0) {
      return;
    }
    await Bun.sleep(1_000);
  }
  throw new Error(`marker probe failed (${entryUrl}): ${label}`);
}

async function sshOk(host: string, port: number, script: string, timeoutMs = 90_000) {
  const res = await sshExec({
    host,
    port,
    user: "root",
    credential: E2E_DOCKER_SSH_CREDENTIAL,
    remoteScript: script,
    timeoutMs,
  });
  if (res.code !== 0) {
    throw new Error(`ssh ${host}:${port} failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  process.env.DATABASE_PATH = dbPath;

  const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
  if (!existsSync(statePath)) {
    throw new Error(`missing harness state ${statePath} (run api-harness first)`);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { pairId: number };
  const pair1 = state.pairId;

  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);

  const pair1Row = db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(pair1);
  if (!pair1Row) throw new Error(`pair1 ${pair1} missing from e2e db`);

  const enc = await encryptVpnPassword(env.masterKey, "e2e");
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('e2e-exit-alias', ?, ?, 'root', ?, ?, 'working')`,
    [EXIT_SSH.host, EXIT_SSH.port, enc.ciphertext, enc.nonce],
  );
  const exitAliasId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;

  const baseConfig = e2eRelayConfig();
  const pairSecrets = await generateRelayPairSecrets();
  const encSecrets = await encryptRelaySecrets(env.masterKey, pairSecrets);
  db.run(
    `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
     VALUES ('multi-chain-b', ?, ?, ?, ?, ?, 'draft')`,
    [
      pair1Row.entry_profile_id,
      exitAliasId,
      JSON.stringify(baseConfig),
      encSecrets.ciphertext,
      encSecrets.nonce,
    ],
  );
  const pair2 = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;

  // Docker e2e uses rathole (not xray-tiered), so apply skips ensureRelayPairPortsOnApply — allocate
  // explicitly so pair2 gets isolated p<id> units and does not restart pair1 legacy services.
  const allocatedPorts = allocatePortsForPair(db, {
    pairId: pair2,
    entryProfileId: pair1Row.entry_profile_id,
    exitProfileId: exitAliasId,
    shareBackbone: false,
  });
  const config = relayPairConfigSchema.parse({
    ...baseConfig,
    shareBackbone: false,
    allocatedPorts,
  });
  db.run(`UPDATE relay_pairs SET config_json = ? WHERE id = ?`, [JSON.stringify(config), pair2]);

  const entryMarkerUrl = await resolveEntryMarkerUrl();
  console.log(`multi-chain: entry marker url for pair1 probes: ${entryMarkerUrl}`);

  console.log("multi-chain: baseline marker before pair2 apply");
  await waitForMarker("before pair2 apply", entryMarkerUrl);

  console.log(`multi-chain: applying pair2 id=${pair2} (shared entry, alias exit profile)…`);
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pair2,
    sshExec,
  });
  db.query(
    `UPDATE relay_pairs SET apply_status = ?, last_apply_error = NULL, last_apply_at = datetime('now') WHERE id = ?`,
  ).run("applied", pair2);

  const appliedRow = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(pair2);
  if (!appliedRow) throw new Error(`pair2 ${pair2} missing after apply`);
  const appliedConfig = relayPairConfigSchema.parse(JSON.parse(appliedRow.config_json));

  await waitForMarker("after pair2 apply", entryMarkerUrl);
  console.log("multi-chain: traffic ok with both pairs applied");

  const scope = pairTeardownScope(db, pair2, pair1Row.entry_profile_id, exitAliasId, appliedConfig);
  const entryScript = buildChainTeardownScript(
    appliedConfig,
    "entry",
    ENTRY_SSH.port,
    scope,
  );
  const exitScript = buildChainTeardownScript(appliedConfig, "exit", EXIT_SSH.port, scope);
  await sshOk(ENTRY_SSH.host, ENTRY_SSH.port, entryScript, 180_000);
  await sshOk(EXIT_SSH.host, EXIT_SSH.port, exitScript, 180_000);

  releasePortsForPair(db, pair2, {
    releaseSharedBackboneIfUnused: scope.includeSharedBackbone,
    entryProfileId: pair1Row.entry_profile_id,
    exitProfileId: exitAliasId,
  });
  db.query(`UPDATE relay_pairs SET apply_status = 'removed' WHERE id = ?`).run(pair2);

  const pair1Unit = `vpn-relay-p${pair1}-entry.service`;
  // Docker e2e has no systemd (see docker/e2e-relay-activate.sh); production uses units.
  const entryRelayHealthCheck = `if command -v systemctl >/dev/null 2>&1; then
  systemctl is-active ${pair1Unit} 2>/dev/null || systemctl is-active vpn-relay.service
else
  pgrep -x rathole >/dev/null && ss -tlnp 2>/dev/null | grep -qE ':24680\\s' && echo active
fi`;
  const unitOut = await sshOk(ENTRY_SSH.host, ENTRY_SSH.port, entryRelayHealthCheck);
  if (!unitOut.includes("active")) {
    throw new Error(`pair1 entry relay not healthy after pair2 teardown: ${unitOut}`);
  }

  await waitForMarker("after pair2 teardown", entryMarkerUrl);

  console.log(`multi-chain: re-applying pair1 id=${pair1} for downstream harness checks`);
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pair1,
    sshExec,
  });
  db.query(
    `UPDATE relay_pairs SET apply_status = ?, last_apply_error = NULL, last_apply_at = datetime('now') WHERE id = ?`,
  ).run("applied", pair1);

  const cookie = readFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), "utf8").trim();
  await reapplyHarnessEarlyTerminate({
    pairId: pair1,
    apiBase: "http://127.0.0.1:3099/api",
    cookie,
  });
  await sshOk(
    ENTRY_SSH.host,
    ENTRY_SSH.port,
    "/docker/e2e-relay-activate.sh entry",
    120_000,
  );

  console.log("multi-chain teardown check passed: pair1 healthy, pair2 removed");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}