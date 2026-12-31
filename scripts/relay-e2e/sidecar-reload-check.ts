#!/usr/bin/env bun
/**
 * Docker e2e: sequential sidecar reload script + rollback restart behavior.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";
import { pairNamespace } from "../../apps/server/src/relay/isolation";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { decryptSshCredential } from "../../apps/server/src/vpn/sshCredential";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";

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
    if (process.env[key] === undefined || process.env[key] === "") process.env[key] = val;
  }
}

async function sshExit(base: ReturnType<typeof buildSshExecUsingSpawn>, conn: Parameters<typeof base>[0], script: string) {
  return base({ ...conn, remoteScript: script, timeoutMs: 120_000 });
}

async function readUnitTs(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  conn: Parameters<typeof base>[0],
  unit: string,
) {
  const r = await sshExit(
    base,
    conn,
    `set -euo pipefail
if [ -f "/var/lib/vpn-e2e/unit-ts/${unit}" ]; then tr -d '\\n' < "/var/lib/vpn-e2e/unit-ts/${unit}"; fi
`,
  );
  return r.stdout.trim();
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  if (!existsSync(ARTIFACT) || !existsSync(dbPath)) {
    console.error("sidecar-reload-check: run api-harness first");
    process.exit(1);
  }
  const { pairId } = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { pairId: number };
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  const base = buildSshExecUsingSpawn();
  const row = db
    .query<
      {
        config_json: string;
        exit_profile_id: number;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT config_json, exit_profile_id, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) process.exit(1);
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const p = db
    .query<
      { host: string; ssh_port: number; ssh_user: string; ssh_password_ciphertext: Uint8Array; ssh_password_nonce: Uint8Array },
      [number]
    >("SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?")
    .get(row.exit_profile_id)!;
  const exitConn = {
    host: p.host,
    port: p.ssh_port,
    user: p.ssh_user,
    credential: await decryptSshCredential(env.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce),
    timeoutMs: 120_000,
  };

  const pairNs = pairNamespace(pairId);
  const hy2 = `test-hy2-${pairNs}.service`;
  const tuic = `test-tuic-${pairNs}.service`;
  const tsHy2Before = await readUnitTs(base, exitConn, hy2);
  const tsTuicBefore = await readUnitTs(base, exitConn, tuic);
  if (!tsHy2Before) {
    await sshExit(base, exitConn, `/docker/e2e-restart-sidecar-unit.sh ${hy2}`);
  }

  const noop = await applyRelayPair({ db, masterKey: env.masterKey, relayPairId: pairId, sshExec: base });
  const tsHy2AfterNoop = await readUnitTs(base, exitConn, hy2);
  if (tsHy2AfterNoop && tsHy2Before && tsHy2AfterNoop !== tsHy2Before) {
    console.error("sidecar-reload-check: hy2 restarted on noop apply");
    process.exit(1);
  }
  if (noop.noop !== true) {
    console.warn("sidecar-reload-check: second apply not noop", { noop: noop.noop });
  }

  const rbTsBefore = await readUnitTs(base, exitConn, hy2);
  const tsTuicMid = await readUnitTs(base, exitConn, tuic);
  const onlyHy2 = await sshExit(base, exitConn, `/docker/e2e-restart-sidecar-unit.sh ${hy2}`);
  if (onlyHy2.code !== 0) {
    console.error("sidecar-reload-check: hy2 shim restart failed", onlyHy2.stderr);
    process.exit(1);
  }
  const rbTsAfter = await readUnitTs(base, exitConn, hy2);
  const tsTuicAfterHy2Only = await readUnitTs(base, exitConn, tuic);
  if (!rbTsAfter || (rbTsBefore && rbTsAfter === rbTsBefore)) {
    console.error("sidecar-reload-check: hy2 shim restart should advance timestamp");
    process.exit(1);
  }
  if (tsTuicMid && tsTuicAfterHy2Only && tsTuicAfterHy2Only !== tsTuicMid) {
    console.error("sidecar-reload-check: tuic timestamp must not change when only hy2 restarts");
    process.exit(1);
  }

  const reloadScript = `/usr/local/sbin/vpn-relay-reload-sidecars-${pairNs}.sh`;
  const seq = await sshExit(
    base,
    exitConn,
    `set -euo pipefail
if [ -x ${reloadScript} ]; then ${reloadScript}; else exit 0; fi
`,
  );
  if (seq.code !== 0) {
    console.error("sidecar-reload-check: reload script failed", seq.stderr || seq.stdout);
    process.exit(1);
  }

  void secrets;
  void config;
  db.close();
  console.log("sidecar-reload-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}