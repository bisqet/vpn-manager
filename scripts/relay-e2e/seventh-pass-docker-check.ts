#!/usr/bin/env bun
/**
 * Docker seventh-pass: import + cosmetic live files, first apply noop, forced failure + full rollback.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "../../apps/server/src/db/migrate";
import { loadEnv } from "../../apps/server/src/env";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { generateRelayPairSecrets } from "../../apps/server/src/relay/keys";
import { relayImportLive } from "../../apps/server/src/routes/relayImport";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { encryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";
import { e2eRelayConfig } from "./render-fixtures";

const ROOT = join(import.meta.dir, "../..");
const ENTRY = { host: "127.0.0.1", port: 10022, user: "root", password: "e2e" };
const EXIT = { host: "127.0.0.1", port: 10023, user: "root", password: "e2e" };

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

async function remoteDigest(
  sshExec: SshExecFn,
  conn: typeof ENTRY,
  paths: string[],
): Promise<Record<string, string>> {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  const r = await sshExec({
    ...conn,
    remoteScript: `set -euo pipefail
for f in ${quoted}; do
  if [ -e "$f" ]; then
    mode=$(stat -c '%a %U:%G' "$f")
    body=$(sha256sum "$f" | awk '{print $1}')
    echo "___DIGEST___$f___$mode___$body___END___"
  fi
done
`,
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  const out: Record<string, string> = {};
  const re = /___DIGEST___(.+?)___(\d+ \S+:\S+)___([a-f0-9]+)___END___/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(r.stdout)) !== null) {
    out[m[1]!] = `${m[2]} ${m[3]}`;
  }
  return out;
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  process.env.RELAY_E2E_LOG_APPLY_DRIFT = "1";

  const base = buildSshExecUsingSpawn();
  let restarts = 0;
  let uploadCount = 0;
  const sshExec: SshExecFn = async (args) => {
    if (/systemctl (restart|try-restart|reload)/.test(args.remoteScript)) restarts += 1;
    if (args.remoteScript.includes("sha256sum")) uploadCount += 1;
    return base(args);
  };

  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/seventh-pass-docker.db");
  mkdirSync(join(ROOT, "scripts/relay-e2e/.tmp"), { recursive: true });
  const db = new Database(dbPath);
  migrate(db);

  const env = loadEnv();
  const encPass = await encryptVpnPassword(env.masterKey, "e2e");
  const mkProfile = (label: string, host: string, port: number) => {
    const r = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, ?, 'root', ?, ?, 'working') RETURNING id`,
      )
      .get(label, host, port, encPass.ciphertext, encPass.nonce) as { id: number };
    return r.id;
  };
  const entryId = mkProfile("seventh-entry", ENTRY.host, ENTRY.port);
  const exitId = mkProfile("seventh-exit", EXIT.host, EXIT.port);

  const config = e2eRelayConfig();
  config.adoption = {
    ...(config.adoption ?? {}),
    skipExitSubsPipeline: true,
    skipSidecarInstallScript: true,
  };
  const secretsPath = join(ROOT, "scripts/relay-e2e/fixtures/secrets.json");
  const secrets = existsSync(secretsPath)
    ? (JSON.parse(readFileSync(secretsPath, "utf8")) as Awaited<ReturnType<typeof generateRelayPairSecrets>>)
    : await generateRelayPairSecrets();
  const enc = await encryptRelaySecrets(env.masterKey, secrets);
  const pair = db
    .query(`INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`)
    .get("seventh-docker", entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce) as {
    id: number;
  };

  const waitForPath = async (conn: typeof ENTRY, remotePath: string) => {
    for (let i = 0; i < 90; i++) {
      const r = await sshExec({
        ...conn,
        remoteScript: `test -f '${remotePath.replace(/'/g, "'\\''")}'`,
        timeoutMs: 15_000,
      });
      if (r.code === 0) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`timeout waiting for ${remotePath} on ${conn.port}`);
  };
  await waitForPath(ENTRY, "/etc/vpn-relay/rathole-server.toml");
  await waitForPath(EXIT, "/etc/vpn-relay/rathole-client.v4.toml");

  const importResult = await relayImportLive({
    db,
    masterKey: env.masterKey,
    relayPairId: pair.id,
    sshExec,
    importSubscribers: false,
  });
  const postImportRow = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(pair.id)!;
  const postImportCfg = JSON.parse(postImportRow.config_json) as RelayPairConfig;
  if (
    !postImportCfg.adoption?.exitRatholeClientV4TomlSnapshot?.trim() ||
    !postImportCfg.adoption?.sidecarAdoptions?.length
  ) {
    console.error("seventh-pass-docker: import did not capture adoption snapshots", {
      importResult,
      adoptionKeys: Object.keys(postImportCfg.adoption ?? {}),
      sidecarSlots: postImportCfg.adoption?.sidecarAdoptions?.map((s) => s.slot),
    });
    process.exit(1);
  }

  restarts = 0;
  uploadCount = 0;
  const applyResult = await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pair.id,
    sshExec,
  });
  if (!applyResult.noop || restarts > 0 || uploadCount > 0) {
    console.error("seventh-pass-docker: expected import-first apply noop", {
      applyResult,
      restarts,
      uploadCount,
    });
    process.exit(1);
  }

  const watchPaths = [
    "/etc/vpn-relay/fast.json",
    "/etc/vpn-relay/rathole-client.toml",
    "/etc/vpn-relay/backbone.active",
    "/etc/vpn-relay/rathole-client.v4.toml",
  ];
  const beforeExit = await remoteDigest(sshExec, EXIT, watchPaths);

  const row = db.query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?").get(
    pair.id,
  )!;
  const cfg = JSON.parse(row.config_json) as RelayPairConfig;
  if (cfg.exitAddresses) {
    cfg.exitAddresses.tlsName = `${cfg.exitAddresses.tlsName ?? "relay.test"}-rollback-probe`;
  }
  cfg.adoption = {
    ...(cfg.adoption ?? {}),
    skipExitSubsPipeline: true,
    skipSidecarInstallScript: true,
  };
  db.query("UPDATE relay_pairs SET config_json = ? WHERE id = ?").run(JSON.stringify(cfg), pair.id);

  process.env.RELAY_E2E_FORCE_EXIT_DEPLOY = "1";
  process.env.RELAY_E2E_INJECT_FAIL_PHASE = "deploy_configs";
  let failed = false;
  try {
    await applyRelayPair({
      db,
      masterKey: env.masterKey,
      relayPairId: pair.id,
      sshExec,
    });
  } catch {
    failed = true;
  } finally {
    delete process.env.RELAY_E2E_FORCE_EXIT_DEPLOY;
    delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
  }
  if (!failed) {
    console.error("seventh-pass-docker: expected injected deploy_configs failure");
    process.exit(1);
  }

  const afterExit = await remoteDigest(sshExec, EXIT, watchPaths);
  for (const p of watchPaths) {
    if (beforeExit[p] && beforeExit[p] !== afterExit[p]) {
      console.error("seventh-pass-docker: rollback digest mismatch", p, beforeExit[p], afterExit[p]);
      process.exit(1);
    }
  }
  for (const [p, digest] of Object.entries(beforeExit)) {
    if (!digest.startsWith("600 ")) continue;
    if (afterExit[p] && !afterExit[p]!.startsWith("600 ")) {
      console.error("seventh-pass-docker: mode not preserved after rollback", p, afterExit[p]);
      process.exit(1);
    }
  }

  db.close();
  console.log("seventh-pass-docker-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}