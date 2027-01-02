#!/usr/bin/env bun
/**
 * After api-harness first apply: second apply must be a true no-op (no SFTP verify, no restarts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";
import { buildRelayDesiredState } from "../../apps/server/src/relay/relayDesiredState";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { filterChangedFiles } from "../../apps/server/src/relay/relayApplyPaths";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { decryptSshCredential } from "../../apps/server/src/vpn/sshCredential";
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
  const db = openE2eDatabase(dbPath, env.masterKey);

  const base = buildSshExecUsingSpawn();
  let sftpUploads = 0;
  let restarts = 0;
  const sshExec: SshExecFn = async (args) => {
    if (args.remoteScript.includes(".vpnmgr-tmp-") && args.remoteScript.includes("sha256sum")) {
      sftpUploads += 1;
    }
    if (/systemctl (restart|try-restart|reload)/.test(args.remoteScript)) restarts += 1;
    return base(args);
  };

  const row = db
    .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array; entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT config_json, secrets_ciphertext, secrets_nonce, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) {
    console.error("apply-noop-check: pair not found", pairId);
    process.exit(1);
  }
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  let secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const loadPass = async (profileId: number) => {
    const p = db
      .query<
        { host: string; ssh_port: number; ssh_user: string; ssh_password_ciphertext: Uint8Array; ssh_password_nonce: Uint8Array },
        [number]
      >("SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?")
      .get(profileId)!;
    return {
      host: p.host,
      port: p.ssh_port,
      user: p.ssh_user,
      credential: await decryptSshCredential(env.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce),
      timeoutMs: 300_000,
    };
  };
  const entryConn = await loadPass(row.entry_profile_id);
  const exitConn = await loadPass(row.exit_profile_id);

  const processStamp = async () => {
    const r = await base({
      ...exitConn,
      remoteScript: `set -euo pipefail
pid=${pairId}
pns="p\${pid}"
hy2_cfg="/opt/vpn-manager/sidecars/\${pns}/hy2/config.yaml"
tuic_cfg="/opt/vpn-manager/sidecars/\${pns}/tuic/config.json"
if [ -f "$hy2_cfg" ]; then
  pgrep -af hysteria | grep -F "$hy2_cfg" | head -n1 | awk '{print $1}' || true
elif [ -f /opt/vpn-manager/test-hy2/config.yaml ]; then
  pgrep -af hysteria | grep -F /opt/vpn-manager/test-hy2/config.yaml | head -n1 | awk '{print $1}' || true
fi
if command -v systemctl >/dev/null 2>&1; then
  units="test-hy2-\${pns}.service test-tuic-\${pns}.service test-vless-vision-\${pns}.service"
  if [ ! -f "$hy2_cfg" ]; then
    units="test-hy2.service test-tuic.service"
  fi
  for u in $units; do
    if systemctl cat "$u" >/dev/null 2>&1; then
      systemctl show -p ActiveEnterTimestamp --value "$u" 2>/dev/null | tr -d '\\n'
      printf '\\n'
    fi
  done
fi
`,
      timeoutMs: 60_000,
    });
    return r.stdout.trim();
  };

  const stampBefore = await processStamp();

  const result = await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec,
  });

  const stampAfter = await processStamp();
  if (stampBefore && stampAfter && stampBefore !== stampAfter) {
    console.error("apply-noop-check FAILED: data-plane process stamp changed on noop apply", {
      stampBefore,
      stampAfter,
    });
    db.close();
    process.exit(1);
  }

  if (sftpUploads > 0 || restarts > 0 || !result.noop) {
    const state = await buildRelayDesiredState({
      db,
      relayPairId: pairId,
      config,
      secrets,
      sshExec: base,
      entryConn,
      exitConn,
    });
    const drift = {
      ...filterChangedFiles(state.entryDesired, state.entryActual),
      ...filterChangedFiles(state.exitDesired, state.exitActual),
    };
    console.error("apply-noop-check FAILED", {
      sftpUploads,
      restarts,
      noop: result.noop,
      driftPaths: Object.keys(drift),
    });
    db.close();
    process.exit(1);
  }
  db.close();
  console.log("apply-noop-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}