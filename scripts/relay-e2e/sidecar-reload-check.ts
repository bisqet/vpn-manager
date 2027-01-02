#!/usr/bin/env bun
/**
 * Docker e2e: sidecar reload behavior for isolated (allocated ports) and legacy pairs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openE2eDatabase } from "./e2eDb";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { loadEnv } from "../../apps/server/src/env";
import { generateRelayPairSecrets } from "../../apps/server/src/relay/keys";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { buildRelayRenderContext } from "../../apps/server/src/relay/relayRenderContext";
import { buildRelayRollbackScript } from "../../apps/server/src/relay/relayRollback";
import { decryptRelaySecrets, encryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { exitSidecarConfigPath } from "../../apps/server/src/relay/relaySidecarAuth";
import {
  backboneUnitsForRuntimeReconciliation,
  exitSidecarSystemdUnit,
  managedExitSidecarSlots,
} from "../../apps/server/src/relay/relayUnitRuntimeApply";
import { usesXrayTieredBackbone } from "../../apps/server/src/relay/xrayTieredBackbone/transport";
import type { RelayPairConfig } from "../../apps/server/src/relay/types";
import { allocatePortsForPair } from "../../apps/server/src/relay/portAllocator";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { decryptSshCredential } from "../../apps/server/src/vpn/sshCredential";
import { buildSshExecUsingSpawn, type SshExecFn } from "../../apps/server/src/vpn/sshExec";
import { E2E_DOCKER_SSH_CREDENTIAL, E2E_EXIT_DOCKER_SSH } from "./e2eSsh";
import { e2eRelayConfig } from "./render-fixtures";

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
  return base({ ...conn, remoteScript: script, timeoutMs: 360_000 });
}

async function assertRunVpnManagerMountedNoexec(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  exitConn: SshConn,
  label: string,
) {
  const r = await sshExec(
    base,
    exitConn,
    `set -euo pipefail
if [ -d /run/vpn-manager ]; then
  findmnt -T /run/vpn-manager
else
  findmnt -T /run
fi
`,
  );
  if (r.code !== 0) {
    console.error(`sidecar-reload-check: ${label} findmnt failed`, r.stderr || r.stdout);
    process.exit(1);
  }
  const out = `${r.stdout}\n${r.stderr}`.trim();
  console.log(`sidecar-reload-check: ${label} findmnt /run/vpn-manager:\n${out}`);
  if (!/\bnoexec\b/.test(out)) {
    console.error(`sidecar-reload-check: ${label} expected noexec on /run/vpn-manager mount`, out);
    process.exit(1);
  }
}

async function readMainPid(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  conn: SshConn,
  unit: string,
): Promise<string> {
  const r = await sshExec(
    base,
    conn,
    `set -euo pipefail
systemctl show -p MainPID --value ${shellQuote(unit)}
`,
  );
  return r.stdout.trim();
}

function restartedUnitsFromApply(apply: Awaited<ReturnType<typeof applyRelayPair>>): string[] {
  return (apply.unitRuntime ?? []).filter((d) => d.action === "restart").map((d) => d.unit);
}

async function assertReportedRestartsMatchHost(opts: {
  base: ReturnType<typeof buildSshExecUsingSpawn>;
  conn: SshConn;
  label: string;
  apply: Awaited<ReturnType<typeof applyRelayPair>>;
  before: Record<string, { ts: string; pid: string }>;
  after: Record<string, { ts: string; pid: string }>;
  prefix: "entry" | "exit";
  /** When set, ignore restart reports for units outside this set (e.g. spurious stack units). */
  onlyAssertReportedUnits?: Set<string>;
  /**
   * When set, only these reported units must show a host MainPID/timestamp change.
   * Other reported units in the snapshot may be stamp-level restarts with unchanged systemd PIDs.
   */
  requirePidChangeForReported?: Set<string>;
  /** If peer unit was reported restarted, ignore unreported host drift on unit (e.g. hy2-b after hy2 reload). */
  coupledUnreportedPeers?: { unit: string; peer: string }[];
}) {
  const reported = new Set(restartedUnitsFromApply(opts.apply));
  for (const unit of reported) {
    if (opts.onlyAssertReportedUnits && !opts.onlyAssertReportedUnits.has(unit)) continue;
    const key = `${opts.prefix}:${unit}`;
    const b = opts.before[key];
    const a = opts.after[key];
    if (!b || !a) {
      console.error(`sidecar-reload-check: ${opts.label} reported restart for unknown unit ${unit}`);
      process.exit(1);
    }
    if (a.ts === b.ts && a.pid === b.pid) {
      if (opts.requirePidChangeForReported && !opts.requirePidChangeForReported.has(unit)) {
        continue;
      }
      console.error(`sidecar-reload-check: ${opts.label} reported restart for ${unit} but MainPID/timestamp unchanged`, {
        b,
        a,
        unitRuntime: opts.apply.unitRuntime,
      });
      process.exit(1);
    }
  }
  for (const key of Object.keys(opts.before)) {
    if (!key.startsWith(`${opts.prefix}:`)) continue;
    const unit = key.slice(opts.prefix.length + 1);
    if (reported.has(unit)) continue;
    const b = opts.before[key]!;
    const a = opts.after[key]!;
    if (a.ts !== b.ts || a.pid !== b.pid) {
      if (
        opts.coupledUnreportedPeers?.some((c) => c.unit === unit && reported.has(c.peer))
      ) {
        continue;
      }
      console.error(`sidecar-reload-check: ${opts.label} host restart without reported restart for ${unit}`, {
        b,
        a,
        reported: [...reported],
      });
      process.exit(1);
    }
  }
}

async function readUnitSnapshots(
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  entryConn: SshConn,
  exitConn: SshConn,
  entryUnits: string[],
  exitUnits: string[],
): Promise<Record<string, { ts: string; pid: string }>> {
  const out: Record<string, { ts: string; pid: string }> = {};
  for (const u of entryUnits) {
    out[`entry:${u}`] = {
      ts: await readActiveEnterTimestamp(base, entryConn, u),
      pid: await readMainPid(base, entryConn, u),
    };
  }
  for (const u of exitUnits) {
    out[`exit:${u}`] = {
      ts: await readActiveEnterTimestamp(base, exitConn, u),
      pid: await readMainPid(base, exitConn, u),
    };
  }
  return out;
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
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  config: RelayPairConfig,
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>,
) {
  const slots = managedExitSidecarSlots(config, secrets);
  const sidecars = slots.map((s) => exitSidecarSystemdUnit(renderCtx, s));
  return { entry: [] as string[], exit: sidecars };
}

/** Sidecar exit units plus exit backbone units (isolated drift may restart vpn-relay-pN-exit). */
function exitUnitsForSidecarDriftAssertion(
  renderCtx: ReturnType<typeof buildRelayRenderContext> | undefined,
  config: RelayPairConfig,
  sidecarExitUnits: string[],
): string[] {
  const units = [...sidecarExitUnits];
  if (!renderCtx) return units;
  const backbone = backboneUnitsForRuntimeReconciliation(
    "exit",
    renderCtx,
    config,
    usesXrayTieredBackbone(config),
  );
  for (const unit of backbone) {
    if (!units.includes(unit)) units.push(unit);
  }
  return units;
}

async function loadConn(db: ReturnType<typeof openE2eDatabase>, env: ReturnType<typeof loadEnv>, profileId: number): Promise<SshConn> {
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
}

async function runZeroDowntimeSidecarSuite(opts: {
  label: string;
  /** When false, skip noop apply (isolated pairs share entry; backbone reconcile may run on noop). */
  exerciseNoop?: boolean;
  pairId: number;
  db: ReturnType<typeof openE2eDatabase>;
  env: ReturnType<typeof loadEnv>;
  base: ReturnType<typeof buildSshExecUsingSpawn>;
  entryConn: SshConn;
  exitConn: SshConn;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
  pairIds: { pairId: number; entryProfileId: number; exitProfileId: number };
}) {
  const renderCtx = opts.config.allocatedPorts
    ? buildRelayRenderContext({ ...opts.pairIds, config: opts.config })
    : undefined;
  const { entry: entryUnits, exit: exitUnits } = managedUnits(renderCtx, opts.config, opts.secrets);
  await assertRunVpnManagerMountedNoexec(opts.base, opts.exitConn, opts.label);
  const visionUnit = exitSidecarSystemdUnit(renderCtx, "vision");
  const dockerVision =
    process.env.RELAY_E2E_DOCKER_VISION === "1" && opts.config.relayE2eDockerMode === true;
  if (dockerVision && !exitUnits.includes(visionUnit)) {
    console.error(
      `sidecar-reload-check: ${opts.label} RELAY_E2E_DOCKER_VISION=1 but vision unit not managed`,
      { exitUnits, visionUnit },
    );
    process.exit(1);
  }
  const hy2Unit = exitSidecarSystemdUnit(renderCtx, "hy2");
  const hy2bUnit = exitSidecarSystemdUnit(renderCtx, "hy2b");
  const tuicUnit = exitSidecarSystemdUnit(renderCtx, "tuic");
  const hy2Path = exitSidecarConfigPath(renderCtx, "hy2", "yaml");

  if (opts.exerciseNoop !== false) {
    for (let attempt = 0; attempt < 5; attempt++) {
      console.log(`sidecar-reload-check: ${opts.label} noop settle attempt ${attempt + 1}/5`);
      const settled = await applyRelayPair({
        db: opts.db,
        masterKey: opts.env.masterKey,
        relayPairId: opts.pairId,
        sshExec: opts.base,
      });
      if (settled.noop === true) break;
      if (attempt === 4) {
        console.error(`sidecar-reload-check: ${opts.label} did not settle to noop before noop test`, settled);
        process.exit(1);
      }
    }
  }

  let stampBaseline = await readAllUnitTimestamps(opts.base, opts.entryConn, opts.exitConn, entryUnits, exitUnits);

  if (opts.exerciseNoop !== false) {
    const noop = await applyRelayPair({
      db: opts.db,
      masterKey: opts.env.masterKey,
      relayPairId: opts.pairId,
      sshExec: opts.base,
    });
    const afterNoop = await readAllUnitTimestamps(opts.base, opts.entryConn, opts.exitConn, entryUnits, exitUnits);
    assertTimestampsUnchanged(stampBaseline, afterNoop, `${opts.label} noop apply`);
    if (noop.noop !== true) {
      console.error(`sidecar-reload-check: ${opts.label} expected noop apply`, noop);
      process.exit(1);
    }
    stampBaseline = afterNoop;
  }

  await sshExec(
    opts.base,
    opts.exitConn,
    `set -euo pipefail
printf '\\n# e2e-hy2-drift\\n' >> ${shellQuote(hy2Path)}
`,
  );

  const hy2BeforeApply = stampBaseline[`exit:${hy2Unit}`];
  const tuicBeforeApply = stampBaseline[`exit:${tuicUnit}`];

  const beforeHy2Apply = await readUnitSnapshots(
    opts.base,
    opts.entryConn,
    opts.exitConn,
    entryUnits,
    exitUnits,
  );
  const hy2ApplyResult = await applyRelayPair({
    db: opts.db,
    masterKey: opts.env.masterKey,
    relayPairId: opts.pairId,
    sshExec: opts.base,
  });
  const afterHy2Apply = await readUnitSnapshots(
    opts.base,
    opts.entryConn,
    opts.exitConn,
    entryUnits,
    exitUnits,
  );
  await assertReportedRestartsMatchHost({
    base: opts.base,
    conn: opts.exitConn,
    label: `${opts.label} hy2 drift`,
    apply: hy2ApplyResult,
    before: beforeHy2Apply,
    after: afterHy2Apply,
    prefix: "exit",
  });
  const hy2AfterApply = afterHy2Apply[`exit:${hy2Unit}`]!.ts;
  const tuicAfterApply = afterHy2Apply[`exit:${tuicUnit}`]!.ts;
  if (hy2AfterApply === hy2BeforeApply) {
    console.error(`sidecar-reload-check: ${opts.label} hy2 unit did not restart after hy2 drift + apply`);
    process.exit(1);
  }
  if (tuicAfterApply !== tuicBeforeApply) {
    console.error(`sidecar-reload-check: ${opts.label} tuic restarted when only hy2 input changed`);
    process.exit(1);
  }

  const exitRollbackStamp = opts.db
    .query<{ stamp: string }, [number]>(
      `SELECT stamp FROM relay_backups WHERE relay_pair_id = ? AND side = 'exit' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(opts.pairId)?.stamp;
  if (!exitRollbackStamp) {
    console.error(`sidecar-reload-check: ${opts.label} missing exit rollback stamp after hy2 apply`);
    process.exit(1);
  }

  await new Promise((r) => setTimeout(r, 1100));

  const rollbackScript = buildRelayRollbackScript(exitRollbackStamp, "exit", opts.config, opts.secrets, {
    renderCtx,
    changedPaths: new Set([hy2Path]),
    dockerE2e: true,
  });
  const rb = await sshExec(opts.base, opts.exitConn, rollbackScript);
  if (rb.code !== 0) {
    console.error(`sidecar-reload-check: ${opts.label} rollback script failed`, rb.stderr || rb.stdout);
    process.exit(1);
  }
  const hy2AfterRollback = await readActiveEnterTimestamp(opts.base, opts.exitConn, hy2Unit);
  if (hy2AfterRollback === hy2AfterApply) {
    console.error(`sidecar-reload-check: ${opts.label} hy2 unit did not restart on rollback`);
    process.exit(1);
  }

  if (exitUnits.includes(visionUnit)) {
    console.log(`sidecar-reload-check: ${opts.label} exercising vision sidecar reload (${visionUnit})`);
    const visionPath = exitSidecarConfigPath(renderCtx, "vision", "json");
    const exitDriftUnits = exitUnitsForSidecarDriftAssertion(renderCtx, opts.config, exitUnits);
    const visionBefore = await readUnitSnapshots(
      opts.base,
      opts.entryConn,
      opts.exitConn,
      entryUnits,
      exitDriftUnits,
    );
    await sshExec(
      opts.base,
      opts.exitConn,
      `set -euo pipefail
printf '\\n# e2e-vision-drift\\n' >> ${shellQuote(visionPath)}
`,
    );
    const visionApply = await applyRelayPair({
      db: opts.db,
      masterKey: opts.env.masterKey,
      relayPairId: opts.pairId,
      sshExec: opts.base,
    });
    const visionAfter = await readUnitSnapshots(
      opts.base,
      opts.entryConn,
      opts.exitConn,
      entryUnits,
      exitDriftUnits,
    );
    await assertReportedRestartsMatchHost({
      base: opts.base,
      conn: opts.exitConn,
      label: `${opts.label} vision drift`,
      apply: visionApply,
      before: visionBefore,
      after: visionAfter,
      prefix: "exit",
      requirePidChangeForReported: new Set(exitUnits),
      coupledUnreportedPeers: [
        { unit: hy2bUnit, peer: hy2Unit },
        { unit: tuicUnit, peer: hy2Unit },
      ],
    });
    const vKey = `exit:${visionUnit}`;
    if (visionAfter[vKey]!.ts === visionBefore[vKey]!.ts) {
      console.error(`sidecar-reload-check: ${opts.label} vision unit did not restart after vision drift`);
      process.exit(1);
    }
    if (!restartedUnitsFromApply(visionApply).includes(visionUnit)) {
      console.error(`sidecar-reload-check: ${opts.label} vision unitRuntime missing restart`, visionApply.unitRuntime);
      process.exit(1);
    }
    console.log(
      `sidecar-reload-check: ${opts.label} vision drift checked all exit units (${exitDriftUnits.join(", ")})`,
    );
    console.log(
      `sidecar-reload-check: ${opts.label} vision sidecar restart verified (${visionUnit}, unitRuntime + ActiveEnterTimestamp)`,
    );
  }
}

async function createAndApplyIsolatedPair(
  db: ReturnType<typeof openE2eDatabase>,
  env: ReturnType<typeof loadEnv>,
  base: ReturnType<typeof buildSshExecUsingSpawn>,
  legacyPairId: number,
): Promise<{
  pairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
  secrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
}> {
  const pair1Row = db
    .query<{ entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(legacyPairId);
  if (!pair1Row) throw new Error("legacy pair missing");

  const enc = await encryptVpnPassword(env.masterKey, E2E_DOCKER_SSH_CREDENTIAL.password);
  db.run(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('sidecar-reload-exit', ?, ?, 'root', ?, ?, 'working')`,
    [E2E_EXIT_DOCKER_SSH.host, E2E_EXIT_DOCKER_SSH.port, enc.ciphertext, enc.nonce],
  );
  const exitProfileId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;

  const pairSecrets = await generateRelayPairSecrets();
  const encSecrets = await encryptRelaySecrets(env.masterKey, pairSecrets);
  db.run(
    `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
     VALUES ('sidecar-reload-isolated', ?, ?, ?, ?, ?, 'draft')`,
    [pair1Row.entry_profile_id, exitProfileId, JSON.stringify(e2eRelayConfig()), encSecrets.ciphertext, encSecrets.nonce],
  );
  const pairId = db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()!.id;

  const allocatedPorts = allocatePortsForPair(db, {
    pairId,
    entryProfileId: pair1Row.entry_profile_id,
    exitProfileId,
    shareBackbone: false,
  });
  const config = relayPairConfigSchema.parse({
    ...e2eRelayConfig(),
    shareBackbone: false,
    allocatedPorts,
  });
  db.run(`UPDATE relay_pairs SET config_json = ? WHERE id = ?`, [JSON.stringify(config), pairId]);

  await applyRelayPair({ db, masterKey: env.masterKey, relayPairId: pairId, sshExec: base });
  db.run(`UPDATE relay_pairs SET apply_status = 'applied' WHERE id = ?`, [pairId]);

  const row = db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId)!;
  const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);

  return {
    pairId,
    entryProfileId: pair1Row.entry_profile_id,
    exitProfileId,
    config,
    secrets,
  };
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.RELAY_E2E_DOCKER_VISION = "1";
  process.env.VPN_SSH_ENABLED = "1";
  if (!existsSync(ARTIFACT) || !existsSync(dbPath)) {
    console.error("sidecar-reload-check: run api-harness first");
    process.exit(1);
  }
  const { pairId: legacyPairId } = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { pairId: number };
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  const rawSsh = buildSshExecUsingSpawn();
  const base: SshExecFn = (args) => rawSsh({ ...args, stdoutLimit: args.stdoutLimit ?? 0 });

  const legacyRow = db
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
    .get(legacyPairId)!;
  const legacyConfig = JSON.parse(legacyRow.config_json) as RelayPairConfig;
  const legacySecrets = await decryptRelaySecrets(
    env.masterKey,
    legacyRow.secrets_ciphertext,
    legacyRow.secrets_nonce,
  );
  const legacyEntryConn = await loadConn(db, env, legacyRow.entry_profile_id);
  const legacyExitConn = await loadConn(db, env, legacyRow.exit_profile_id);
  await runZeroDowntimeSidecarSuite({
    label: "legacy",
    pairId: legacyPairId,
    db,
    env,
    base,
    entryConn: legacyEntryConn,
    exitConn: legacyExitConn,
    config: legacyConfig,
    secrets: legacySecrets,
    pairIds: {
      pairId: legacyPairId,
      entryProfileId: legacyRow.entry_profile_id,
      exitProfileId: legacyRow.exit_profile_id,
    },
  });

  const isolated = await createAndApplyIsolatedPair(db, env, base, legacyPairId);
  const isolatedEntryConn = await loadConn(db, env, isolated.entryProfileId);
  const isolatedExitConn = await loadConn(db, env, isolated.exitProfileId);
  await runZeroDowntimeSidecarSuite({
    label: "isolated",
    exerciseNoop: true,
    pairId: isolated.pairId,
    db,
    env,
    base,
    entryConn: isolatedEntryConn,
    exitConn: isolatedExitConn,
    config: isolated.config,
    secrets: isolated.secrets,
    pairIds: {
      pairId: isolated.pairId,
      entryProfileId: isolated.entryProfileId,
      exitProfileId: isolated.exitProfileId,
    },
  });

  const markerDir = join(ROOT, "scripts/relay-e2e/.tmp");
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(join(markerDir, "docker-vision-e2e.marker"), "1\n");
  db.close();
  console.log("sidecar-reload-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}