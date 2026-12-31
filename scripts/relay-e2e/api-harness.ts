#!/usr/bin/env bun
/**
 * Docker e2e API harness: create pair + subscriber, apply/sync, entry subs sync.
 * Requires relay containers running with SSH (127.0.0.1:10022 entry, :10023 exit).
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";
import { createApp } from "../../apps/server/src/index";
import { hashPassword } from "../../apps/server/src/auth/password";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { refreshRelaySubscriberArtifactsInDb } from "../../apps/server/src/relay/relaySubscriberSync";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { E2E_DOCKER_SSH_CREDENTIAL } from "./e2eSsh";
import { e2eRelayConfig } from "./render-fixtures";
import { allocatePortsForPair } from "../../apps/server/src/relay/portAllocator";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { isolatedSkipsPerPairSubsPipeline } from "../../apps/server/src/relay/isolatedRelay";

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
const ARTIFACT = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const sshExec = buildSshExecUsingSpawn();
const ENTRY_SSH_HOST = "127.0.0.1";
const ENTRY_SSH_PORT = 10022;
const EXIT_SSH_HOST = "127.0.0.1";
const EXIT_SSH_PORT = 10023;

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  process.env.DATABASE_PATH = dbPath;
  mkdirSync(join(ROOT, "scripts/relay-e2e/.tmp"), { recursive: true });
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  db.query("DELETE FROM users").run();
  const adminHash = await hashPassword("e2e-admin");
  db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", adminHash);
  const app = createApp(db, env, { relay: { sshExec } });
  const server = Bun.serve({ port: 3099, fetch: app.fetch, idleTimeout: 255 });
  await Bun.sleep(300);

  const base = "http://127.0.0.1:3099/api";
  const jar: { cookie?: string } = {};
  async function api(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (jar.cookie) headers.set("cookie", jar.cookie);
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const set = res.headers.get("set-cookie");
    if (set) {
    jar.cookie = set.split(";")[0]!;
    writeFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), jar.cookie);
  }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { res, json, text };
  }

  const login = await api("/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "e2e-admin" }),
  });
  if (!login.res.ok) throw new Error(`login failed: ${login.text}`);

  const mkProfile = async (label: string, host: string, port: number) => {
    const enc = await encryptVpnPassword(env.masterKey, "e2e");
    const r = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, ?, 'root', ?, ?, 'working') RETURNING id`,
      )
      .get(label, host, port, enc.ciphertext, enc.nonce) as { id: number };
    return r.id;
  };

  const entryId = await mkProfile("e2e-entry", ENTRY_SSH_HOST, ENTRY_SSH_PORT);
  const exitId = await mkProfile("e2e-exit", EXIT_SSH_HOST, EXIT_SSH_PORT);
  const config = e2eRelayConfig();
  const pairRes = await api("/relay-pairs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "docker-e2e-proof",
      entryProfileId: entryId,
      exitProfileId: exitId,
      config,
    }),
  });
  if (!pairRes.res.ok) throw new Error(`create pair: ${pairRes.text}`);
  const pairId = (pairRes.json as { relayPair: { id: number } }).relayPair.id;

  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entryId,
    exitProfileId: exitId,
    shareBackbone: config.shareBackbone !== false,
  });
  const configWithPorts = relayPairConfigSchema.parse({ ...config, allocatedPorts });
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(
    JSON.stringify(configWithPorts),
    pairId,
  );

  const token = "22222222-2222-4222-8222-222222222222";
  const subRes = await api(`/relay-pairs/${pairId}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "E2E-Proof", token }),
  });
  if (!subRes.res.ok) throw new Error(`create subscriber: ${subRes.text}`);
  const subId = (subRes.json as { id: number }).id;

  console.log("api-harness: applying relay pair (direct SSH, may take several minutes)…");
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec,
  });
  db.query(
    `UPDATE relay_pairs SET apply_status = ?, last_apply_error = NULL, last_apply_at = datetime('now') WHERE id = ?`,
  ).run("applied", pairId);

  const pairSecretsRow = db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array; config_json: string }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce, config_json FROM relay_pairs WHERE id = ?",
    )
    .get(pairId)!;
  const secretsAfterApply = await decryptRelaySecrets(
    env.masterKey,
    pairSecretsRow.secrets_ciphertext,
    pairSecretsRow.secrets_nonce,
  );
  const pairConfig = JSON.parse(pairSecretsRow.config_json) as ReturnType<typeof e2eRelayConfig>;
  refreshRelaySubscriberArtifactsInDb({
    db,
    relayPairId: pairId,
    subId,
    config: pairConfig,
    secrets: secretsAfterApply,
  });

  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec,
  });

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
    .get(pairId);
  if (entryHopRp) {
    console.log(`api-harness: enabling early_terminate on routing profile ${entryHopRp.id}`);
    const patch = await api(`/routing/${entryHopRp.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terminationMode: "early_terminate", defaultAction: "use_chain", rules: [] }),
    });
    if (!patch.res.ok) throw new Error(`patch early_terminate: ${patch.text}`);
    const applyRouting = await api(`/routing/${entryHopRp.id}/apply?sync=1`, { method: "POST" });
    if (!applyRouting.res.ok) throw new Error(`apply routing early_terminate: ${applyRouting.text}`);
    await applyRelayPair({
      db,
      masterKey: env.masterKey,
      relayPairId: pairId,
      sshExec,
    });
  }

  const skipEntrySubsSync =
    configWithPorts.relayE2eDockerMode === true || isolatedSkipsPerPairSubsPipeline(configWithPorts);
  if (!skipEntrySubsSync) {
    let entrySyncErr = "";
    for (let attempt = 0; attempt < 90; attempt++) {
      const sync = await sshExec({
        host: ENTRY_SSH_HOST,
        port: ENTRY_SSH_PORT,
        user: "root",
        credential: E2E_DOCKER_SSH_CREDENTIAL,
        remoteScript: "/usr/local/bin/vpn-subs-sync",
        timeoutMs: 120_000,
      });
      if (sync.code === 0) {
        entrySyncErr = "";
        break;
      }
      entrySyncErr = sync.stderr || sync.stdout;
      await Bun.sleep(2_000);
    }
    if (entrySyncErr) throw new Error(`entry subs sync: ${entrySyncErr}`);
  } else {
    console.log("api-harness: skip entry vpn-subs-sync (isolated pair uses panel subs URL)");
  }

  writeFileSync(
    ARTIFACT,
    JSON.stringify({ pairId, subId, token, entryHttps: "https://172.30.0.10:8443" }, null, 2) + "\n",
  );
  console.log("api-harness ok:", ARTIFACT);
  const keep = process.argv.includes("--keep-server");
  if (!keep) {
    server.stop(true);
    db.close();
  } else {
    console.log("api-harness server left running on :3099 (relay e2e proof)");
    await new Promise(() => {});
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}