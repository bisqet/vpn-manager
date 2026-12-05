#!/usr/bin/env bun
/**
 * After api-harness first apply: second apply must be a true no-op (no SFTP verify, no restarts).
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "../../apps/server/src/db/migrate";
import { loadEnv } from "../../apps/server/src/env";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";

const ROOT = join(import.meta.dir, "../..");
const ARTIFACT = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");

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
  process.env.VPN_SSH_ENABLED = "1";
  process.env.RELAY_APPLY_LOG_CHANGES = "1";
  if (!existsSync(ARTIFACT)) {
    console.error("apply-noop-check: missing harness state", ARTIFACT);
    process.exit(1);
  }
  if (!existsSync(dbPath)) {
    console.error("apply-noop-check: missing harness db", dbPath);
    process.exit(1);
  }
  const { pairId } = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { pairId: number };
  const env = loadEnv();
  const db = new Database(dbPath);
  migrate(db);

  const base = buildSshExecUsingSpawn();
  let uploadVerifies = 0;
  let restarts = 0;
  const sshExec: SshExecFn = async (args) => {
    if (args.remoteScript.includes("sha256sum")) uploadVerifies += 1;
    if (/systemctl (restart|try-restart|reload)/.test(args.remoteScript)) restarts += 1;
    return base(args);
  };

  const result = await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec,
  });
  db.close();

  if (uploadVerifies > 0 || restarts > 0) {
    console.error("apply-noop-check FAILED: uploads/restarts", { uploadVerifies, restarts });
    process.exit(1);
  }
  if (!result.noop) {
    console.error("apply-noop-check FAILED: expected noop result (drift without uploads is unexpected)", {
      uploadVerifies,
      restarts,
    });
    process.exit(1);
  }
  console.log("apply-noop-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}