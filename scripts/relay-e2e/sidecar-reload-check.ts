#!/usr/bin/env bun
/**
 * Docker e2e: pair-apply sidecar/backbone reload behavior (no restart shims).
 * (a) noop apply leaves every managed unit ActiveEnterTimestamp unchanged.
 * (b) hy2-only drift restarts only the hy2 sidecar unit.
 * (c) rollback after a hy2 apply restarts the hy2 sidecar again.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { loadEnv } from "../../apps/server/src/env";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import {
  buildRelayRenderContext,
  resolveRelayRenderContext,
} from "../../apps/server/src/relay/relayRenderContext";
import { buildRelayRollbackScript } from "../../apps/server/src/relay/relayRollback";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { exitSidecarConfigPath } from "../../apps/server/src/relay/relaySidecarAuth";
import {
  backboneUnitsForRuntimeReconciliation,
  exitSidecarSystemdUnit,
  managedExitSidecarSlots,
} from "../../apps/server/src/relay/relayUnitRuntimeApply";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { usesXrayTieredBackbone } from "../../apps/server/src/relay/xrayTieredBackbone/transport";
import { decryptSshCredential } from "../../apps/server/src/vpn/sshCredential";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";

const ROOT = join(import.meta.dir, "../..");
const ARTIFACT = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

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

type SshConn = {
  host: string;
  port: number;
  user: string;
  credential: Awaited<ReturnType<typeof decryptSshCredential>>;
  timeoutMs: number;
};

async function sshExec(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  conn: SshConn,
  script: string,
) {
  return base({ ...conn, remoteScript: script, timeoutMs: 120_000 });
}

async function readActiveEnterTimestamp(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  conn: SshConn,
  unit: string,
): Promise<string> {
  const r = await sshExec(
    base,
    conn,
    `set -euo pipefail
systemctl show -p ActiveEnterTimestamp --value ${shellQuote(unit)}
`,
  );
  const ts = r.stdout.trim();
  if (r.code !== 0 || !ts || ts === "n/a") {
    console.error(`sidecar-reload-check: missing ActiveEnterTimestamp for ${unit}`, r.stderr || r.stdout);
    process.exit(1);
  }
  return ts;
}

async function readAllUnitTimestamps(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  entryConn: SshConn,
  exitConn: SshConn,
  entryUnits: string[],
  exitUnits: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const u of entryUnits) {
    out[`entry:${u}`] = await readActiveEnterTimestamp(base, entryConn, u);
  }
  for (const u of exitUnits) {
    out[`exit:${u}`] = await readActiveEnterTimestamp(base, exitConn, u);
  }
  return out;
}

function assertTimestampsUnchanged(before: Record<string, string>, after: Record<string, string>, label: string) {
  for (const key of Object.keys(before)) {
    if (after[key] !== before[key]) {
      console.error(`sidecar-reload-check: ${label} changed timestamp for ${key}`, {
        before: before[key],
        after: after[key],
      });
      process.exit(1);
    }
  }
}

function managedUnits(
  ctx: ReturnType<typeof resolveRelayRenderContext>,
  config: RelayPairConfig,
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>,
) {
  const xrayTiered = usesXrayTieredBackbone(config);
  const entry = backboneUnitsForRuntimeReconciliation("entry", ctx, config, xrayTiered);
  const exitBackbone = backboneUnitsForRuntimeReconciliation("exit", ctx, config, xrayTiered);
  const slots = managedExitSidecarSlots(config, secrets);
  const sidecars = slots.map((s) => exitSidecarSystemdUnit(ctx, s));
  return { entry, exit: [...exitBackbone, ...sidecars] };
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
        entry_profile_id: number;
        exit_profile_id: number;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT config_json, entry_profile_id, exit_profile_id, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) process.exit(1);

  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const pairIds = {
    pairId,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
  };
  const ctx = resolveRelayRenderContext(config, undefined, pairIds);
  const pathCtx = config.allocatedPorts ? buildRelayRenderContext({ ...pairIds, config }) : undefined;
  const { entry: entryUnits, exit: exitUnits } = managedUnits(ctx, config, secrets);

  const loadConn = async (profileId: number): Promise<SshConn> => {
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
      timeoutMs: 120_000,
    };
  };
  const entryConn = await loadConn(row.entry_profile_id);
  const exitConn = await loadConn(row.exit_profile_id);

  const hy2Unit = exitSidecarSystemdUnit(ctx, "hy2");
  const tuicUnit = exitSidecarSystemdUnit(ctx, "tuic");
  const hy2Path = exitSidecarConfigPath(pathCtx, "hy2", "yaml");

  const baseline = await readAllUnitTimestamps(base, entryConn, exitConn, entryUnits, exitUnits);

  const noop = await applyRelayPair({ db, masterKey: env.masterKey, relayPairId: pairId, sshExec: base });
  const afterNoop = await readAllUnitTimestamps(base, entryConn, exitConn, entryUnits, exitUnits);
  assertTimestampsUnchanged(baseline, afterNoop, "noop apply");
  if (noop.noop !== true) {
    console.error("sidecar-reload-check: expected noop apply", noop);
    process.exit(1);
  }

  const exitRollbackStamp = db
    .query<{ stamp: string }, [number]>(
      `SELECT stamp FROM relay_backups WHERE relay_pair_id = ? AND side = 'exit' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(pairId)?.stamp;
  if (!exitRollbackStamp) {
    console.error("sidecar-reload-check: missing exit rollback stamp");
    process.exit(1);
  }

  await sshExec(
    base,
    exitConn,
    `set -euo pipefail
printf '\\n# e2e-hy2-drift\\n' >> ${shellQuote(hy2Path)}
`,
  );

  const hy2BeforeApply = afterNoop[`exit:${hy2Unit}`];
  const tuicBeforeApply = afterNoop[`exit:${tuicUnit}`];

  await applyRelayPair({ db, masterKey: env.masterKey, relayPairId: pairId, sshExec: base });
  const hy2AfterApply = await readActiveEnterTimestamp(base, exitConn, hy2Unit);
  const tuicAfterApply = await readActiveEnterTimestamp(base, exitConn, tuicUnit);
  if (hy2AfterApply === hy2BeforeApply) {
    console.error("sidecar-reload-check: hy2 unit did not restart after hy2 drift + apply");
    process.exit(1);
  }
  if (tuicAfterApply !== tuicBeforeApply) {
    console.error("sidecar-reload-check: tuic restarted when only hy2 input changed");
    process.exit(1);
  }

  await new Promise((r) => setTimeout(r, 1100));

  const rollbackScript = buildRelayRollbackScript(exitRollbackStamp, "exit", config, secrets, {
    renderCtx: config.allocatedPorts ? ctx : undefined,
    dockerE2e: true,
    changedPaths: new Set([hy2Path]),
  });
  const rb = await sshExec(base, exitConn, rollbackScript);
  if (rb.code !== 0) {
    console.error("sidecar-reload-check: rollback script failed", rb.stderr || rb.stdout);
    process.exit(1);
  }
  const hy2AfterRollback = await readActiveEnterTimestamp(base, exitConn, hy2Unit);
  if (hy2AfterRollback === hy2AfterApply) {
    console.error("sidecar-reload-check: hy2 unit did not restart on rollback");
    process.exit(1);
  }

  db.close();
  console.log("sidecar-reload-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}