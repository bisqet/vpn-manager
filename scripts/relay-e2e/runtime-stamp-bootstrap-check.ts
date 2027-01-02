#!/usr/bin/env bun
/**
 * Delete all unit-runtime stamps, re-apply with unchanged config: must not restart backbone/sidecar units.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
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
  if (!existsSync(ARTIFACT) || !existsSync(dbPath)) {
    console.error("runtime-stamp-bootstrap-check: missing harness artifacts");
    process.exit(1);
  }
  const { pairId } = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { pairId: number };
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  const row = db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) process.exit(1);

  const base = buildSshExecUsingSpawn();
  let restarts = 0;
  const sshExec: SshExecFn = async (args) => {
    if (/systemctl (restart|try-restart)/.test(args.remoteScript)) restarts += 1;
    return base(args);
  };

  const loadPass = async (profileId: number) => {
    const p = db
      .query<
        {
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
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

  const clearStamps = `set -euo pipefail
find /var/lib -path '*/unit-runtime/*.applied-sha256' -delete 2>/dev/null || true
find /var/lib/vpn-manager-relay/unit-runtime -name '*.applied-sha256' -delete 2>/dev/null || true
`;
  for (const profileId of [row.entry_profile_id, row.exit_profile_id]) {
    const conn = await loadPass(profileId);
    await base({ ...conn, remoteScript: clearStamps, timeoutMs: 60_000 });
  }

  const timestampSnapScript = `set -euo pipefail
pid=${pairId}
for u in test-hy2-p\${pid}.service test-tuic-p\${pid}.service test-vless-vision-p\${pid}.service test-hy2.service test-tuic.service test-vless-vision.service; do
  f="/var/lib/vpn-e2e/unit-ts/\${u}"
  if [ -f "\$f" ]; then tr -d '\\n' <"\$f"; printf '\\n'; fi
done
`;
  const exitConn = await loadPass(row.exit_profile_id);
  const pidSnap = await base({
    ...exitConn,
    remoteScript: timestampSnapScript,
    timeoutMs: 30_000,
  });
  const pidsBefore = pidSnap.stdout.trim();

  const result = await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec,
  });

  const pidsAfter = (
    await base({
      ...exitConn,
      remoteScript: timestampSnapScript,
      timeoutMs: 30_000,
    })
  ).stdout.trim();

  const hadRuntimeRestart = result.unitRuntime?.some((d) => d.action === "restart") === true;
  if (restarts > 0 || pidsBefore !== pidsAfter || hadRuntimeRestart) {
    console.error("runtime-stamp-bootstrap-check FAILED", {
      restarts,
      pidsBefore,
      pidsAfter,
      noop: result.noop,
      hadRuntimeRestart,
      unitRuntime: result.unitRuntime,
    });
    process.exit(1);
  }
  console.log("runtime-stamp-bootstrap-check OK");
  db.close();
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}