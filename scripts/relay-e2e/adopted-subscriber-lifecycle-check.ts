#!/usr/bin/env bun
/**
 * Docker e2e: adopted live-like pair — subscriber add / rotate / delete with hy2 + panel proofs.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { hashPassword } from "../../apps/server/src/auth/password";
import { openE2eDatabase } from "./e2eDb";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "../../apps/server/src/relay/adoptExistingPairFixture";
import { buildRelayDesiredState } from "../../apps/server/src/relay/relayDesiredState";
import {
  decryptRelaySecrets,
  encryptRelaySecrets,
} from "../../apps/server/src/relay/relaySecretsCrypto";
import type { RelayPairConfig, RelayPairSecrets } from "../../apps/server/src/relay/types";
import { createApp } from "../../apps/server/src/index";
import { loadEnv } from "../../apps/server/src/env";
import { relayImportLive } from "../../apps/server/src/routes/relayImport";
import { buildExitDeploySftpFiles } from "../../apps/server/src/relay/relayExitSubsDeploy";
import { ensureVisionRealityMaterial } from "../../apps/server/src/relay/keys";
import { listRelaySubscribers } from "../../apps/server/src/relay/relaySubscriberDb";
import { hy2UserNameForRow } from "../../apps/server/src/relay/relaySubscriberDesired";
import { refreshRelaySubscriberArtifactsInDb } from "../../apps/server/src/relay/relaySubscriberSync";
import { renderExitSubsHttpServerPy } from "../../apps/server/src/relay/relaySubsExitSync";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";

import { E2E_ENTRY_DOCKER_SSH, E2E_EXIT_DOCKER_SSH } from "./e2eSsh";

const ROOT = join(import.meta.dir, "../..");
const ENTRY = E2E_ENTRY_DOCKER_SSH;
const EXIT = E2E_EXIT_DOCKER_SSH;
const EXIT_C = "relay-e2e-exit-1";
const ENTRY_C = "relay-e2e-entry-1";

const ADOPTED_PANEL_HOST = process.env.ADOPTED_PANEL_HOST ?? "203.0.113.20";
const ADOPTED_PANEL_PORT = process.env.ADOPTED_PANEL_PORT ?? "22053";
const HOST_PANEL_DB = join(ROOT, "scripts/relay-e2e/.tmp/adopted-panel-host.db");
const HOST_PANEL_STATE = join(ROOT, "scripts/relay-e2e/.tmp/adopted-panel-http-state.json");
const STUB_PY = join(ROOT, "scripts/relay-e2e/docker/adopted-panel-stub.py");
const SEED_PY = join(ROOT, "scripts/relay-e2e/docker/seed-adopted-panel-db.py");

const DOCKER_EXEC_TIMEOUT_MS = 120_000;
const PANEL_STUB_READY_MS = 45_000;
const IMPORT_READY_MS = 90_000;
const RELAY_IMPORT_TIMEOUT_MS = 6 * 60_000;
const APPLY_TIMEOUT_MS = 8 * 60_000;
const SUBS_SYNC_TOTAL_MS = 4 * 60_000;
const SUBS_SYNC_SSH_TIMEOUT_MS = 45_000;
const HY2_RELAY_READY_MS = 90_000;
const HY2_PROOF_ATTEMPTS = 45;
const HY2_PROOF_DOCKER_TIMEOUT_MS = 35_000;
const XRAY_VISION_DOCKER_TIMEOUT_MS = 90_000;

let hostPanelStub: ReturnType<typeof Bun.spawn> | null = null;

/** Same subscriber token as api-harness / e2e-proof (fixtures/e2e-subscriber-token.txt). */
const ORIG_TOKEN = readFileSync(
  join(ROOT, "scripts/relay-e2e/fixtures/e2e-subscriber-token.txt"),
  "utf8",
).trim();
const ORIG_HY2_USER = "user-alpha";
const ORIG_HY2_PASS = "hy2-user-pass-alpha";
const ENTRY_HY2_OBFS = "entry-hy2-fast-obfs-not-exit-sidecar";
/** Rathole forwards entry UDP 25443 to exit hysteria sidecar in docker e2e. */
const ENTRY_HY2_RATHOLE_PORT = 25443;

let hy2ProofObfs = "";

function phaseLog(phase: string) {
  console.log(`adopted-subscriber-lifecycle: ${phase}`);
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
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dockerExecTimed(
  container: string,
  script: string,
  timeoutMs: number,
  label: string,
) {
  const proc = Bun.spawn(["docker", "exec", container, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exitPromise = proc.exited;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      proc.kill();
      resolve("timeout");
    }, timeoutMs);
  });
  const raced = await Promise.race([exitPromise.then((c) => ({ kind: "exit" as const, code: c })), timeoutPromise]);
  if (timer) clearTimeout(timer);
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  if (raced === "timeout") {
    throw new Error(`${label}: docker exec timed out after ${timeoutMs}ms\nstderr: ${stderr.slice(0, 500)}`);
  }
  return { code: raced.code, stdout, stderr };
}

async function dockerExec(script: string) {
  return dockerExecTimed(EXIT_C, script, DOCKER_EXEC_TIMEOUT_MS, "exit docker exec");
}

async function dockerExecEntry(script: string) {
  return dockerExecTimed(ENTRY_C, script, DOCKER_EXEC_TIMEOUT_MS, "entry docker exec");
}

/** Fixture uses TEST-NET-3 entry IP; docker e2e entry container is 172.30.0.10. */
function remapDockerEntryPaths(entryFiles: Record<string, string>, dockerEntryIpv4: string) {
  const fixtureIp = "203.0.113.10";
  for (const key of Object.keys(entryFiles)) {
    if (entryFiles[key]!.includes(fixtureIp)) {
      entryFiles[key] = entryFiles[key]!.replaceAll(fixtureIp, dockerEntryIpv4);
    }
  }
}

function writeStagingDir(files: Record<string, string>, role: "entry" | "exit"): string {
  const base = join(ROOT, "scripts/relay-e2e/.tmp", `adopted-staging-${role}`);
  rmSync(base, { recursive: true, force: true });
  for (const [p, content] of Object.entries(files)) {
    const dest = join(base, p.replace(/^\//, ""));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  return base;
}

const PRESERVE_RATHOLE_ENTRY = ["/etc/vpn-relay/rathole-server.toml"] as const;
/** Keep harness nginx/subs-http; adopted vpn-subs-sync must match adopted subs-users + sync key. */
const PRESERVE_ENTRY_SUBS = ["/etc/nginx/conf.d/vpn-subs.conf", "/usr/local/lib/vpn-subs/server.py"] as const;
const PRESERVE_RATHOLE_EXIT = [
  "/etc/vpn-relay/rathole-client.toml",
  "/etc/vpn-relay/rathole-client.v4.toml",
  "/etc/vpn-relay/rathole-client.v6.toml",
] as const;
async function preserveLiveRatholeFromContainers(
  entryFiles: Record<string, string>,
  exitFiles: Record<string, string>,
) {
  async function readFromContainer(container: string, path: string, label: string): Promise<string | null> {
    const q = path.replace(/'/g, "'\\''");
    const r = await dockerExecTimed(container, `cat '${q}'`, 15_000, label);
    if (r.code === 0 && r.stdout.trim().length > 0) return r.stdout;
    return null;
  }
  for (const p of PRESERVE_RATHOLE_ENTRY) {
    const live = await readFromContainer(ENTRY_C, p, `preserve entry ${p}`);
    if (live) entryFiles[p] = live;
  }
  for (const p of PRESERVE_ENTRY_SUBS) {
    const live = await readFromContainer(ENTRY_C, p, `preserve entry ${p}`);
    if (live) entryFiles[p] = live;
  }
  for (const p of PRESERVE_RATHOLE_EXIT) {
    const live = await readFromContainer(EXIT_C, p, `preserve exit ${p}`);
    if (live) exitFiles[p] = live;
  }
  for (const p of ["/etc/vpn-relay/fast.v4.json", "/etc/vpn-relay/fast.v6.json"] as const) {
    const live = await readFromContainer(EXIT_C, p, `preserve exit ${p}`);
    if (live) exitFiles[p] = live;
  }
}

async function dockerCpTree(container: string, stagingDir: string, label: string) {
  const proc = Bun.spawn(["docker", "cp", `${stagingDir}/.`, `${container}:/`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let code: number;
  try {
    code = await withTimeout(proc.exited, 120_000, `${label} docker cp`);
  } catch (e) {
    proc.kill();
    throw e;
  }
  const stderr = await withTimeout(new Response(proc.stderr).text(), 5_000, `${label} docker cp stderr`);
  if (code !== 0) throw new Error(`${label}: docker cp failed: ${stderr}`);
}

function hy2SidecarYaml(obfs: string, users: Record<string, string>) {
  const lines = Object.entries(users).map(([u, p]) => `    ${u}: ${JSON.stringify(p)}`);
  return `listen: :443
obfs:
  type: salamander
  salamander:
    password: ${obfs}
auth:
  type: userpass
  userpass:
${lines.join("\n")}
outbounds:
  - name: direct
    type: direct
acl:
  inline:
    - direct(all)
`;
}

async function remoteSha(sshExec: SshExecFn, conn: typeof ENTRY, path: string): Promise<string> {
  const r = await sshExec({
    ...conn,
    remoteScript: `set -euo pipefail
if [ -f '${path.replace(/'/g, "'\\''")}' ]; then sha256sum '${path.replace(/'/g, "'\\''")}' | awk '{print $1}'; fi
`,
    timeoutMs: 60_000,
  });
  return r.stdout.trim();
}

function panelForeignClientsDigestFromState(): string {
  const state = JSON.parse(readFileSync(HOST_PANEL_STATE, "utf8")) as {
    inbounds?: { tag?: string; settings?: string }[];
  };
  const rows: { inbound?: string; client: unknown }[] = [];
  for (const ib of state.inbounds ?? []) {
    const settings = JSON.parse(ib.settings ?? "{}") as { clients?: { email?: string }[] };
    for (const c of settings.clients ?? []) {
      if (c.email === "foreign-xhttp@example.com" || c.email === "test@example.com") {
        rows.push({ inbound: ib.tag, client: c });
      }
    }
  }
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function ensureAdoptedPanelLoopback() {
  const script = `set -euo pipefail
if ! ip addr show dev lo | grep -q '${ADOPTED_PANEL_HOST}/'; then
  sudo ip addr add '${ADOPTED_PANEL_HOST}/32' dev lo 2>/dev/null || ip addr add '${ADOPTED_PANEL_HOST}/32' dev lo
fi
ping -c1 -W2 '${ADOPTED_PANEL_HOST}' >/dev/null
`;
  const proc = Bun.spawn(["bash", "-lc", script], { stdout: "pipe", stderr: "pipe" });
  let code: number;
  try {
    code = await withTimeout(proc.exited, 15_000, "ensureAdoptedPanelLoopback");
  } catch (e) {
    proc.kill();
    throw e;
  }
  if (code !== 0) {
    const err = await withTimeout(
      new Response(proc.stderr).text(),
      3_000,
      "ensureAdoptedPanelLoopback stderr",
    );
    throw new Error(`loopback alias ${ADOPTED_PANEL_HOST} unavailable: ${err}`);
  }
}

function curlLoginSuccess(body: string): boolean {
  try {
    return (JSON.parse(body) as { success?: boolean }).success === true;
  } catch {
    return /"success"\s*:\s*true/.test(body);
  }
}

async function waitForHostPanelStubLogin() {
  const loginUrl = `http://${ADOPTED_PANEL_HOST}:${ADOPTED_PANEL_PORT}/login`;
  const form = "username=admin&password=admin&twoFactorCode=";
  const deadline = Date.now() + PANEL_STUB_READY_MS;
  let lastErr = "";
  while (Date.now() < deadline) {
    const proc = Bun.spawn(
      ["curl", "-4", "-fsS", "--max-time", "2", "-X", "POST", "-d", form, loginUrl],
      { stdout: "pipe", stderr: "pipe" },
    );
    let code: number;
    try {
      code = await withTimeout(proc.exited, 5_000, "panel stub curl");
    } catch (e) {
      proc.kill();
      lastErr = e instanceof Error ? e.message : String(e);
      await Bun.sleep(500);
      continue;
    }
    const out = await withTimeout(new Response(proc.stdout).text(), 3_000, "panel stub curl stdout");
    const err = await withTimeout(new Response(proc.stderr).text(), 3_000, "panel stub curl stderr");
    if (code === 0 && curlLoginSuccess(out)) return;
    lastErr = err || out || `exit ${code}`;
    await Bun.sleep(500);
  }
  throw new Error(
    `host adopted panel stub did not accept login within ${PANEL_STUB_READY_MS}ms (last: ${lastErr})`,
  );
}

async function startHostPanelStub() {
  if (existsSync(HOST_PANEL_STATE)) unlinkSync(HOST_PANEL_STATE);
  if (existsSync(HOST_PANEL_DB)) unlinkSync(HOST_PANEL_DB);
  const seed = Bun.spawn(["python3", SEED_PY], {
    env: { ...process.env, ADOPTED_PANEL_DB: HOST_PANEL_DB },
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await withTimeout(seed.exited, 30_000, "seed host panel db")) !== 0) {
    throw new Error(`seed host panel db: ${await new Response(seed.stderr).text()}`);
  }
  hostPanelStub = Bun.spawn(["python3", STUB_PY], {
    env: {
      ...process.env,
      ADOPTED_PANEL_DB: HOST_PANEL_DB,
      ADOPTED_PANEL_STATE: HOST_PANEL_STATE,
      ADOPTED_PANEL_BIND: "0.0.0.0",
      ADOPTED_PANEL_PORT,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  try {
    await waitForHostPanelStubLogin();
  } catch (e) {
    stopHostPanelStub();
    throw e;
  }
  phaseLog(`host panel stub ready on ${ADOPTED_PANEL_HOST}:${ADOPTED_PANEL_PORT}`);
}

function stopHostPanelStub() {
  if (hostPanelStub) {
    hostPanelStub.kill();
    hostPanelStub = null;
  }
}

async function activateRelayStack(role: "entry" | "exit") {
  const container = role === "entry" ? ENTRY_C : EXIT_C;
  const label = `${role} e2e-relay-activate`;
  const r = await dockerExecTimed(
    container,
    `/docker/e2e-relay-activate.sh ${role}`,
    180_000,
    label,
  );
  if (r.code !== 0) {
    throw new Error(`${label} failed (exit ${r.code}): ${r.stderr.slice(0, 1200)}`);
  }
}

async function waitForHy2RelayReady() {
  const deadline = Date.now() + HY2_RELAY_READY_MS;
  let lastDiag = "";
  const portRe = `:${ENTRY_HY2_RATHOLE_PORT}\\\\s`;
  while (Date.now() < deadline) {
    const port = await dockerExecTimed(
      ENTRY_C,
      `bash -lc 'ss -ulnp | grep -qE "${portRe}"'`,
      15_000,
      "wait entry hy2 rathole port",
    );
    const exitHy2 = await dockerExecTimed(
      EXIT_C,
      "bash -lc 'pgrep -f \"hysteria server\" >/dev/null && ss -ulnp | grep -qE \":443\\\\s\"'",
      15_000,
      "wait exit hysteria",
    );
    const marker = await dockerExecTimed(
      EXIT_C,
      "bash -lc 'curl -fsS --max-time 2 http://127.0.0.1:18881/ | head -c 24'",
      15_000,
      "wait exit foreign marker",
    );
    if (port.code === 0 && exitHy2.code === 0 && marker.code === 0 && marker.stdout.includes("EXIT")) {
      return;
    }
    lastDiag = [
      `entry:hy2-rathole:${ENTRY_HY2_RATHOLE_PORT}=${port.code}`,
      `exit:hysteria=${exitHy2.code}`,
      `marker=${marker.code}:${marker.stdout.slice(0, 40)}`,
    ].join(" ");
    await Bun.sleep(1000);
  }
  const entrySs = await dockerExecTimed(ENTRY_C, "ss -ulnp", 15_000, "diag entry ss");
  const exitSs = await dockerExecTimed(EXIT_C, "ss -ulnp; pgrep -a rathole || true", 15_000, "diag exit ss");
  throw new Error(
    `hy2 relay not ready within ${HY2_RELAY_READY_MS}ms (last: ${lastDiag})\nentry:\n${entrySs.stdout.slice(0, 800)}\nexit:\n${exitSs.stdout.slice(0, 800)}`,
  );
}

async function hy2ProofOnce(authUser: string, authPass: string): Promise<boolean> {
  const auth = `${authUser}:${authPass}`.replace(/'/g, "'\\''");
  if (!hy2ProofObfs) throw new Error("hy2ProofObfs not set");
  const obfs = hy2ProofObfs.replace(/'/g, "'\\''");
  const server = `172.30.0.10:${ENTRY_HY2_RATHOLE_PORT}`;
  const script = `HY2_SERVER='${server}' HY2_AUTH='${auth}' HY2_OBFS='${obfs}' bash /docker/hy2-proof-client.sh`;
  const { code } = await dockerExecTimed(EXIT_C, script, HY2_PROOF_DOCKER_TIMEOUT_MS, `hy2 proof ${authUser}`);
  return code === 0;
}

async function hy2Proof(authUser: string, authPass: string, label: string) {
  for (let i = 0; i < HY2_PROOF_ATTEMPTS; i++) {
    if (await hy2ProofOnce(authUser, authPass)) return;
    await Bun.sleep(1000);
  }
  const tail = await dockerExecTimed(
    EXIT_C,
    "tail -30 /tmp/hy2-client.log 2>/dev/null || true",
    10_000,
    "hy2 client log tail",
  );
  throw new Error(
    `${label}: hy2 proof failed after ${HY2_PROOF_ATTEMPTS} attempts\n${tail.stdout}`,
  );
}

async function hy2ProofMustFail(authUser: string, authPass: string, label: string) {
  for (let i = 0; i < 5; i++) {
    if (await hy2ProofOnce(authUser, authPass)) {
      throw new Error(`${label}: hy2 unexpectedly succeeded`);
    }
    await Bun.sleep(500);
  }
}

const E2E_XRAY_CONFIG_PATH = "/usr/local/etc/xray/e2e-config.json";

async function loadPairSecrets(db: Database, masterKey: Uint8Array, pairId: number): Promise<RelayPairSecrets> {
  const row = db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) throw new Error("relay pair secrets missing");
  return decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
}

async function refreshExitE2eXrayConfig(
  db: Database,
  masterKey: Uint8Array,
  pairId: number,
  config: RelayPairConfig,
  sshExec: SshExecFn,
): Promise<RelayPairSecrets> {
  const row = db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) throw new Error("relay pair missing for e2e xray refresh");
  let secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const state = await buildRelayDesiredState({
    db,
    relayPairId: pairId,
    config,
    secrets,
    sshExec,
    entryConn: { ...ENTRY, timeoutMs: 120_000 },
    exitConn: { ...EXIT, timeoutMs: 120_000 },
  });
  const e2eJson = state.exitDesired[E2E_XRAY_CONFIG_PATH];
  if (!e2eJson?.trim()) {
    throw new Error("refreshExitE2eXrayConfig: missing desired exit e2e xray json");
  }
  const staging = join(ROOT, "scripts/relay-e2e/.tmp/e2e-xray.json");
  writeFileSync(staging, e2eJson);
  const proc = Bun.spawn(["docker", "cp", staging, `${EXIT_C}:${E2E_XRAY_CONFIG_PATH}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const cpCode = await withTimeout(proc.exited, 30_000, "docker cp e2e xray");
  if (cpCode !== 0) {
    throw new Error(`docker cp e2e xray failed: ${await new Response(proc.stderr).text()}`);
  }
  const enc = await encryptRelaySecrets(masterKey, state.secrets);
  db.query(
    `UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(enc.ciphertext, enc.nonce, pairId);
  const configTest = await dockerExecTimed(
    EXIT_C,
    "xray run -c /usr/local/etc/xray/e2e-config.json -test",
    30_000,
    "exit e2e xray config test",
  );
  if (configTest.code !== 0) {
    throw new Error(
      `exit e2e xray config test failed: ${(configTest.stderr || configTest.stdout).slice(0, 500)}`,
    );
  }
  const activate = await sshExec({
    ...EXIT,
    remoteScript: "/docker/e2e-relay-activate.sh exit",
    timeoutMs: 120_000,
  });
  if (activate.code !== 0) {
    throw new Error(`exit e2e xray activate failed: ${(activate.stderr || activate.stdout).slice(0, 400)}`);
  }
  return state.secrets;
}

async function syncAdoptedExitHy2Sidecar(db: Database, pairId: number, secrets: RelayPairSecrets) {
  const users: Record<string, string> = { [ORIG_HY2_USER]: ORIG_HY2_PASS };
  for (const row of listRelaySubscribers(db, pairId)) {
    if (row.disabled === 1) continue;
    const name = hy2UserNameForRow(row, secrets);
    users[name] = secrets.hy2EntryUserPasswords?.[name] ?? row.token;
  }
  const obfs = hy2ProofObfs || secrets.hy2ObfsPassword;
  if (!obfs) throw new Error("syncAdoptedExitHy2Sidecar: missing hy2 obfs");
  const staging = join(ROOT, "scripts/relay-e2e/.tmp/adopted-exit-hy2.yaml");
  writeFileSync(staging, hy2SidecarYaml(obfs, users));
  const remote = "/opt/vpn-manager/test-hy2/config.yaml";
  await dockerExecTimed(EXIT_C, `mkdir -p /opt/vpn-manager/test-hy2`, 10_000, "mkdir exit hy2");
  const proc = Bun.spawn(["docker", "cp", staging, `${EXIT_C}:${remote}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const cpCode = await withTimeout(proc.exited, 60_000, "docker cp exit hy2");
  if (cpCode !== 0) {
    throw new Error(`docker cp exit hy2 config failed: ${await new Response(proc.stderr).text()}`);
  }
}

async function adoptExitHy2AfterSubscriberMutation(
  db: Database,
  pairId: number,
  secrets: RelayPairSecrets,
  _label: string,
) {
  await syncAdoptedExitHy2Sidecar(db, pairId, secrets);
  await activateRelayStack("exit");
}

async function assertExitHy2ConfigHasUser(hy2User: string, label: string) {
  const escaped = hy2User.replace(/'/g, "'\\''");
  const r = await dockerExecTimed(
    EXIT_C,
    `grep -qF '${escaped}:' /opt/vpn-manager/test-hy2/config.yaml`,
    15_000,
    `exit hy2 config has ${hy2User}`,
  );
  if (r.code !== 0) {
    throw new Error(`${label}: exit hy2 config missing user ${hy2User}`);
  }
}

function hy2PasswordForRow(
  row: { token: string; display_name: string },
  secrets: RelayPairSecrets,
): { hy2User: string; password: string } {
  const hy2User = hy2UserNameForRow(row, secrets);
  const password = secrets.hy2EntryUserPasswords?.[hy2User] ?? row.token;
  return { hy2User, password };
}

/** Docker adopted e2e: deploy subs + vision sidecar only — do not overwrite hy2/tuic sidecars. */
function exitDockerDeployPathAllowed(remotePath: string): boolean {
  if (remotePath.startsWith("/root/vpn-subs")) return true;
  if (remotePath.includes("vless-vision") || remotePath.includes("test-vless-vision")) return true;
  if (remotePath.includes("vpn-relay-reload-sidecars")) return true;
  return false;
}

async function deployExitSubsTreeFromDb(
  db: Database,
  relayPairId: number,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
) {
  for (const row of listRelaySubscribers(db, relayPairId)) {
    if (row.disabled === 1) continue;
    refreshRelaySubscriberArtifactsInDb({
      db,
      relayPairId,
      subId: row.id,
      config,
      secrets,
    });
  }
  const { files: allFiles } = await buildExitDeploySftpFiles({
    db,
    relayPairId,
    config,
    secrets,
    onHostFiles: {},
  });
  const files = Object.fromEntries(
    Object.entries(allFiles).filter(([remotePath]) => exitDockerDeployPathAllowed(remotePath)),
  );
  const stageRoot = join(ROOT, "scripts/relay-e2e/.tmp", "exit-subs-deploy");
  rmSync(stageRoot, { recursive: true, force: true });
  const parentDirs = new Set<string>();
  for (const remotePath of Object.keys(files)) {
    const parent = remotePath.slice(0, remotePath.lastIndexOf("/"));
    if (parent) parentDirs.add(parent);
  }
  for (const dir of [...parentDirs].sort((a, b) => a.length - b.length)) {
    const quoted = dir.replace(/'/g, "'\\''");
    const mk = await dockerExecTimed(EXIT_C, `mkdir -p '${quoted}'`, 20_000, `mkdir ${dir}`);
    if (mk.code !== 0) {
      throw new Error(`mkdir ${dir} on exit failed: ${mk.stderr.slice(0, 300)}`);
    }
  }
  for (const [remotePath, content] of Object.entries(files)) {
    const staging = join(stageRoot, remotePath.replace(/^\//, ""));
    mkdirSync(dirname(staging), { recursive: true });
    writeFileSync(staging, content.endsWith("\n") ? content : `${content}\n`);
    const proc = Bun.spawn(["docker", "cp", staging, `${EXIT_C}:${remotePath}`], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const cpCode = await withTimeout(proc.exited, 60_000, `docker cp ${remotePath}`);
    if (cpCode !== 0) {
      throw new Error(`docker cp ${remotePath} failed: ${await new Response(proc.stderr).text()}`);
    }
  }
}

async function assertVisionSubsMatchesExitE2e(relayE2eDockerMode: boolean) {
  const dockerVision = process.env.RELAY_E2E_DOCKER_VISION === "1" && relayE2eDockerMode;
  const r = await dockerExecTimed(
    EXIT_C,
    dockerVision
      ? "python3 /docker/vision-sub-singbox-parity.py /tmp/pre-sub.json"
      : `python3 - <<'PY'
import json, sys
sub = json.load(open("/tmp/pre-sub.json"))
client = sub[0] if isinstance(sub, list) else sub
vision = next((o for o in client.get("outbounds", []) if o.get("tag") == "vision"), None)
if not vision:
    sys.exit("subscription missing vision outbound")
rs = ((vision.get("streamSettings") or {}).get("realitySettings") or {})
sub_sni = (rs.get("serverName") or "").strip()
sub_sid = (rs.get("shortId") or "").strip()
sub_pk = (rs.get("publicKey") or "").strip()
vnext = ((vision.get("settings") or {}).get("vnext") or [{}])[0]
sub_port = vnext.get("port")
users = vnext.get("users") or [{}]
sub_flow = (users[0].get("flow") or "").strip()
sub_uuid = (users[0].get("id") or "").strip().lower()
srv = json.load(open("/usr/local/etc/xray/e2e-config.json"))
inb = next((i for i in srv.get("inbounds", []) if i.get("tag") == "relay-vision"), None)
if not inb:
    sys.exit("e2e-config missing relay-vision inbound")
srv_port = inb.get("port")
ss = inb.get("streamSettings") or {}
if isinstance(ss, str):
    ss = json.loads(ss)
re = (ss.get("realitySettings") or {})
srv_pk = (re.get("settings") or {}).get("publicKey") or re.get("publicKey") or ""
srv_pk = srv_pk.strip()
srv_sni = ((re.get("serverNames") or [None])[0] or "").strip()
srv_sid = ((re.get("shortIds") or [""])[0] or "").strip()
settings = inb.get("settings") or {}
if isinstance(settings, str):
    settings = json.loads(settings)
clients = settings.get("clients") or []
srv_uuid = (clients[0].get("id") if clients else "") or ""
srv_uuid = srv_uuid.strip().lower()
srv_flow = (clients[0].get("flow") if clients else "") or ""
srv_flow = srv_flow.strip()
errors = []
if sub_port != srv_port:
    errors.append(f"port sub={sub_port!r} srv={srv_port!r}")
if sub_sni.lower() != srv_sni.lower():
    errors.append(f"sni sub={sub_sni!r} srv={srv_sni!r}")
if sub_sid.lower() != srv_sid.lower():
    errors.append(f"sid sub={sub_sid!r} srv={srv_sid!r}")
if not sub_pk or not srv_pk:
    errors.append(f"missing pbk sub={sub_pk!r} srv={srv_pk!r}")
elif sub_pk != srv_pk:
    errors.append(f"pbk mismatch sub={sub_pk[:16]!r} srv={srv_pk[:16]!r}")
if sub_flow.lower() != srv_flow.lower():
    errors.append(f"flow sub={sub_flow!r} srv={srv_flow!r}")
if sub_uuid and srv_uuid and sub_uuid != srv_uuid:
    errors.append(f"uuid sub={sub_uuid} srv={srv_uuid}")
if errors:
    sys.exit("; ".join(errors))
print("vision_sub_relay_vision_ok")
PY`,
    30_000,
    dockerVision ? "preflight vision subs vs sing-box sidecar" : "preflight vision subs vs e2e-config",
  );
  if (r.code !== 0) {
    throw new Error(`vision subscription reality preflight failed: ${(r.stderr || r.stdout).slice(0, 600)}`);
  }
  const okLine = (r.stdout || "").trim().split("\n").find((l) => l.includes("vision_sub_"));
  if (okLine) phaseLog(okLine);
}

async function rebuildExitSubsBundle() {
  const r = await dockerExecTimed(
    EXIT_C,
    "bash -lc '/usr/local/bin/vpn-subs-build-exit'",
    120_000,
    "vpn-subs-build-exit",
  );
  if (r.code !== 0) {
    throw new Error(`vpn-subs-build-exit failed (exit ${r.code}): ${r.stderr.slice(0, 800)}`);
  }
}

async function syncEntrySubs(sshExec: SshExecFn) {
  const deadline = Date.now() + SUBS_SYNC_TOTAL_MS;
  let lastErr = "";
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const r = await sshExec({
      ...ENTRY,
      remoteScript: "timeout 40 /usr/local/bin/vpn-subs-sync",
      timeoutMs: SUBS_SYNC_SSH_TIMEOUT_MS,
    });
    if (r.code === 0) return;
    lastErr = (r.stderr || r.stdout).trim().slice(0, 400);
    await Bun.sleep(2000);
  }
  throw new Error(
    `entry subs sync failed after ${attempt} attempts within ${SUBS_SYNC_TOTAL_MS}ms: ${lastErr}`,
  );
}

async function xrayVisionProofOnce(token: string): Promise<boolean> {
  const { code } = await dockerExecTimed(
    EXIT_C,
    `XRAY_PORT_WAIT_LOOPS=45 XRAY_MARKER_URLS='http://127.0.0.1:18881/ http://172.30.0.20:18881/' XRAY_PROOF_TOKEN='${token}' XRAY_SUB_LOCAL='/root/vpn-subs/users/${token}/xray.json' bash /docker/xray-vision-proof.sh`,
    XRAY_VISION_DOCKER_TIMEOUT_MS,
    `xray vision proof ${token}`,
  );
  return code === 0;
}

async function xrayVisionProof(token: string, label: string) {
  for (let i = 0; i < HY2_PROOF_ATTEMPTS; i++) {
    if (await xrayVisionProofOnce(token)) return;
    await Bun.sleep(1000);
  }
  const tail = await dockerExecTimed(
    EXIT_C,
    "tail -80 /tmp/xray-vision.log 2>/dev/null; tail -5 /tmp/vision-loopback.out 2>/dev/null; tail -5 /tmp/vision-loopback.err 2>/dev/null; python3 -c \"import json; c=json.load(open('/tmp/xray-vision.json')); o=next(x for x in c['outbounds'] if x.get('tag')=='vision'); print('vision_user', ((o.get('settings') or {}).get('vnext') or [{}])[0].get('users', [{}])[0].get('id')); rs=(o.get('streamSettings') or {}).get('realitySettings') or {}; print('vision_pk', (rs.get('publicKey') or '')[:16], 'sid', rs.get('shortId'))\" 2>/dev/null || true",
    15_000,
    "xray vision log tail",
  );
  throw new Error(`${label}: vision proof failed after ${HY2_PROOF_ATTEMPTS} attempts\n${tail.stdout}`);
}

async function xrayVisionProofMustFail(token: string, label: string) {
  for (let i = 0; i < 5; i++) {
    if (await xrayVisionProofOnce(token)) {
      throw new Error(`${label}: vision unexpectedly succeeded`);
    }
    await Bun.sleep(500);
  }
}

async function waitImportPathsReady(sshExec: SshExecFn) {
  const deadline = Date.now() + IMPORT_READY_MS;
  while (Date.now() < deadline) {
    const entryReady = await sshExec({
      ...ENTRY,
      remoteScript: "test -s /etc/vpn-relay/rathole-server.toml",
      timeoutMs: 10_000,
    });
    const exitReady = await sshExec({
      ...EXIT,
      remoteScript: "test -s /etc/vpn-relay/rathole-client.v4.toml",
      timeoutMs: 10_000,
    });
    if (entryReady.code === 0 && exitReady.code === 0) return;
    await Bun.sleep(500);
  }
  throw new Error(`import paths not ready within ${IMPORT_READY_MS}ms after adopted seed`);
}

async function main() {
  loadServerDotenv();
  const dockerVisionMarker = join(ROOT, "scripts/relay-e2e/.tmp/docker-vision-e2e.marker");
  if (existsSync(dockerVisionMarker)) {
    process.env.RELAY_E2E_DOCKER_VISION = "1";
  }
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  process.env.RELAY_E2E_ADOPTED_FORCE_XRAY = "1";
  process.env.VPN_SSH_ENABLED = "1";
  process.env.VPN_MANAGER_PANEL_TLS_INSECURE = "1";

  phaseLog("start");

  const fixture = buildAdoptExistingPairFixture();
  const config: RelayPairConfig = {
    ...fixture.config,
    entryAddresses: { ...fixture.config.entryAddresses, ipv4: "172.30.0.10", ipv6: "fd90::10" },
    exitAddresses: {
      ...fixture.config.exitAddresses,
      ipv4: "172.30.0.20",
      ipv6: "fd90::20",
      tlsName: "relay.test",
    },
    relayE2eDockerMode: true,
  };
  let secrets = fixture.secrets;
  const entryFiles = { ...fixture.entryFiles };
  const exitFiles = { ...fixture.exitFiles };

  const obfsA = secrets.hy2ObfsPassword ?? "obfs-password-alpha";
  hy2ProofObfs = obfsA;
  exitFiles["/opt/vpn-manager/test-hy2/config.yaml"] = hy2SidecarYaml(obfsA, {
    [ORIG_HY2_USER]: ORIG_HY2_PASS,
  });
  exitFiles["/opt/vpn-manager/test-hy2-b/config.yaml"] = `listen: :16443\nobfs:\n  type: salamander\n  password: ${secrets.hy2ObfsPasswordB ?? "obfs-password-beta"}\n`;
  if (exitFiles["/root/vpn-subs/subs-users.json"]?.includes("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")) {
    exitFiles["/root/vpn-subs/subs-users.json"] = exitFiles["/root/vpn-subs/subs-users.json"].replaceAll(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ORIG_TOKEN,
    );
  }
  exitFiles["/usr/local/lib/vpn-subs/exit-bundle-http.py"] = renderExitSubsHttpServerPy(
    secrets.subscriptionSyncKey,
  );
  mkdirSync(join(ROOT, "scripts/relay-e2e/.tmp"), { recursive: true });
  remapDockerEntryPaths(entryFiles, config.entryAddresses.ipv4);

  phaseLog("preserve live rathole configs (noise keys)");
  await preserveLiveRatholeFromContainers(entryFiles, exitFiles);
  phaseLog("seed containers (docker cp)");
  const entryStage = writeStagingDir(entryFiles, "entry");
  const exitStage = writeStagingDir(exitFiles, "exit");
  await dockerCpTree(ENTRY_C, entryStage, "entry seed");
  await dockerCpTree(EXIT_C, exitStage, "exit seed");
  await dockerExecTimed(
    ENTRY_C,
    "chmod +x /usr/local/bin/vpn-subs-sync /usr/local/bin/vpn-subs-promote /usr/local/sbin/vpn-relay-fw.sh 2>/dev/null || true; chmod +x /usr/local/sbin/vpn-fast-check.sh 2>/dev/null || true",
    15_000,
    "entry seed chmod",
  );

  phaseLog("seed exit panel sqlite for import probe");
  await dockerExec("python3 /docker/seed-adopted-panel-db.py");

  phaseLog("start host panel stub");
  await ensureAdoptedPanelLoopback();
  await startHostPanelStub();

  phaseLog("activate entry/exit stacks");
  await activateRelayStack("entry");
  await activateRelayStack("exit");

  const env = loadEnv();
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/adopted-lifecycle.db");
  const db = openE2eDatabase(dbPath, env.masterKey);
  db.query("DELETE FROM users").run();
  db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(
    "admin",
    await hashPassword("e2e-admin"),
  );

  const encPass = await encryptVpnPassword(env.masterKey, "e2e");
  const mkProfile = (label: string, host: string, port: number) =>
    (
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, ?, 'root', ?, ?, 'working') RETURNING id`,
        )
        .get(label, host, port, encPass.ciphertext, encPass.nonce) as { id: number }
    ).id;

  const entryId = mkProfile("adopted-entry", ENTRY.host, ENTRY.port);
  const exitId = mkProfile("adopted-exit", EXIT.host, EXIT.port);
  const enc = await encryptRelaySecrets(env.masterKey, secrets);
  const pair = db
    .query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get("adopted-lifecycle", entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce) as {
    id: number;
  };

  const sshExec = buildSshExecUsingSpawn();
  phaseLog("wait import paths");
  await waitImportPathsReady(sshExec);

  phaseLog("relayImportLive");
  const hasLegacyEntryFast = await sshExec({
    ...ENTRY,
    remoteScript: "test -s /etc/vpn-relay/fast.json",
    timeoutMs: 15_000,
  });
  if (hasLegacyEntryFast.code === 0) {
    const entryFastObfs = ENTRY_HY2_OBFS.replace(/'/g, "'\\''");
    const obfsMarker = await sshExec({
      ...ENTRY,
      remoteScript: `grep -q '${entryFastObfs}' /etc/vpn-relay/fast.json`,
      timeoutMs: 15_000,
    });
    if (obfsMarker.code !== 0) {
      throw new Error(`adopted entry fast.json missing entry-side hy2 obfs marker (${ENTRY_HY2_OBFS})`);
    }
  }
  await withTimeout(
    relayImportLive({
      db,
      masterKey: env.masterKey,
      relayPairId: pair.id,
      sshExec,
      importSubscribers: true,
    }),
    RELAY_IMPORT_TIMEOUT_MS,
    "relayImportLive",
  );

  const importedPairRow = db
    .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pair.id);
  if (!importedPairRow) throw new Error("relay pair missing after import");
  const importedConfig = JSON.parse(importedPairRow.config_json) as RelayPairConfig;
  Object.assign(config, {
    ...importedConfig,
    entryAddresses: {
      ...importedConfig.entryAddresses,
      ipv4: "172.30.0.10",
      ipv6: "fd90::10",
    },
    exitAddresses: {
      ...importedConfig.exitAddresses,
      ipv4: "172.30.0.20",
      ipv6: "fd90::20",
      tlsName: importedConfig.exitAddresses.tlsName ?? "relay.test",
    },
    relayE2eDockerMode: true,
  });
  secrets = await decryptRelaySecrets(
    env.masterKey,
    importedPairRow.secrets_ciphertext,
    importedPairRow.secrets_nonce,
  );

  const app = createApp(db, env, { relay: { sshExec } });
  const server = Bun.serve({ port: 3101, fetch: app.fetch, idleTimeout: 255 });
  await Bun.sleep(300);

  const base = "http://127.0.0.1:3101/api";
  const jar: { cookie?: string } = {};
  async function api(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (jar.cookie) headers.set("cookie", jar.cookie);
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const set = res.headers.get("set-cookie");
    if (set) jar.cookie = set.split(";")[0]!;
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { res, json, text };
  }

  phaseLog("api login");
  const login = await api("/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "e2e-admin" }),
  });
  if (!login.res.ok) throw new Error(`login: ${login.text}`);

  phaseLog("exit-panel-credentials");
  await waitForHostPanelStubLogin();
  const creds = await api(`/relay-pairs/${pair.id}/exit-panel-credentials`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      panelHostname: ADOPTED_PANEL_HOST,
      panelWebBasePath: "/",
      panelAdminUsername: "admin",
      panelAdminPassword: "admin",
      panelHttpsPort: Number(ADOPTED_PANEL_PORT),
    }),
  });
  if (!creds.res.ok) throw new Error(`exit-panel-credentials: ${creds.text}`);

  const importedSubs = listRelaySubscribers(db, pair.id);
  if (importedSubs.length !== 1) {
    throw new Error(`expected 1 imported subscriber, got ${importedSubs.length}`);
  }
  const importedSub = importedSubs[0]!;
  if (importedSub.token !== ORIG_TOKEN) {
    throw new Error(
      `imported subscriber token mismatch: expected ${ORIG_TOKEN}, got ${importedSub.token}`,
    );
  }
  phaseLog("refresh exit e2e xray (avoid entry nginx drift from full apply)");
  let panelSecrets = await withTimeout(
    refreshExitE2eXrayConfig(db, env.masterKey, pair.id, config, sshExec),
    APPLY_TIMEOUT_MS,
    "refreshExitE2eXrayConfig",
  );
  panelSecrets = await ensureVisionRealityMaterial(panelSecrets);
  phaseLog("deploy exit subs user tree (provision-style bundles)");
  await deployExitSubsTreeFromDb(db, pair.id, config, panelSecrets);
  db.query(
    `UPDATE relay_pairs SET apply_status = 'applied', last_apply_error = NULL WHERE id = ?`,
  ).run(pair.id);

  const baselineFastExitSubs = await remoteSha(sshExec, EXIT, "/root/vpn-subs/subs-users.json");
  const baselinePanelForeign = panelForeignClientsDigestFromState();
  const baselineFastEntry =
    hasLegacyEntryFast.code === 0
      ? await remoteSha(sshExec, ENTRY, "/etc/vpn-relay/fast.json")
      : null;

  phaseLog("reactivate relay stacks before hy2 baseline");
  await activateRelayStack("entry");
  await activateRelayStack("exit");
  phaseLog("wait hy2 relay ready");
  await waitForHy2RelayReady();
  phaseLog("baseline hy2 + vision proof");
  await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS, "before lifecycle");
  phaseLog("refresh exit subs with vision reality before entry sub parity");
  panelSecrets = await ensureVisionRealityMaterial(panelSecrets);
  refreshRelaySubscriberArtifactsInDb({
    db,
    relayPairId: pair.id,
    subId: importedSub.id,
    config,
    secrets: panelSecrets,
  });
  await deployExitSubsTreeFromDb(db, pair.id, config, panelSecrets);
  const visionRestart = await dockerExecTimed(
    EXIT_C,
    "bash /docker/e2e-restart-sidecar-unit.sh test-vless-vision.service",
    60_000,
    "restart exit vision sidecar for parity",
  );
  if (visionRestart.code !== 0) {
    throw new Error(
      `exit vision sidecar restart failed: ${(visionRestart.stderr || visionRestart.stdout).slice(0, 400)}`,
    );
  }
  phaseLog("rebuild exit subs bundle for sync");
  await rebuildExitSubsBundle();
  await syncEntrySubs(sshExec);
  phaseLog("entry subs sync ok");
  const subFetch = await dockerExecTimed(
    EXIT_C,
    `curl -fsSk --max-time 25 -A v2rayN/6.42 https://172.30.0.10:8443/sub/${importedSub.token} -o /tmp/pre-sub.json && test -s /tmp/pre-sub.json`,
    35_000,
    "preflight entry subscription fetch",
  );
  if (subFetch.code !== 0) {
    throw new Error(
      `entry subscription fetch failed before vision proof: ${(subFetch.stderr || subFetch.stdout).slice(0, 500)}`,
    );
  }
  await assertVisionSubsMatchesExitE2e(config.relayE2eDockerMode === true);
  phaseLog("reactivate exit xray before vision baseline");
  await xrayVisionProof(importedSub.token, "before lifecycle");
  phaseLog("baseline vision proof ok");

  const addToken = "33333333-3333-4333-8333-333333333333";
  const addName = "lifecycle-adopted-add";
  phaseLog("add subscriber");
  const add = await api(`/relay-pairs/${pair.id}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: addName, token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);

  const secretsAfterAdd = await loadPairSecrets(db, env.masterKey, pair.id);
  phaseLog("deploy exit subs after add");
  await deployExitSubsTreeFromDb(db, pair.id, config, secretsAfterAdd);
  const addedRow = listRelaySubscribers(db, pair.id).find((s) => s.token === addToken);
  if (!addedRow) throw new Error("added subscriber row missing after add");
  const { hy2User: newHy2User, password: addHy2Pass } = hy2PasswordForRow(addedRow, secretsAfterAdd);
  phaseLog("reactivate stacks after add");
  await activateRelayStack("entry");
  await activateRelayStack("exit");
  phaseLog("sync exit hy2 sidecar after add (post-activate)");
  await adoptExitHy2AfterSubscriberMutation(db, pair.id, secretsAfterAdd, "after add");
  await assertExitHy2ConfigHasUser(newHy2User, "after add");
  await waitForHy2RelayReady();
  phaseLog("verify add (hy2 + vision)");
  await hy2Proof(newHy2User, addHy2Pass, "after add");
  await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS, "original after add");
  await rebuildExitSubsBundle();
  await syncEntrySubs(sshExec);
  await xrayVisionProof(addToken, "after add");
  phaseLog("after add vision proof ok");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after add");
  }
  if ((await remoteSha(sshExec, EXIT, "/root/vpn-subs/subs-users.json")) === baselineFastExitSubs) {
    throw new Error("subs-users.json unchanged after add");
  }

  const subRow = await api(`/relay-pairs/${pair.id}/subscribers`);
  const added = (subRow.json as { subscribers?: { id: number; token: string }[] }).subscribers?.find(
    (s) => s.token === addToken,
  );
  if (!added) throw new Error("added subscriber missing");

  phaseLog("rotate subscriber");
  const rotate = await api(`/relay-pairs/${pair.id}/subscribers/${added.id}/rotate-token`, {
    method: "POST",
  });
  if (!rotate.res.ok) throw new Error(`rotate: ${rotate.text}`);
  const newToken = (rotate.json as { token: string }).token;
  const secretsAfterRotate = await loadPairSecrets(db, env.masterKey, pair.id);
  phaseLog("deploy exit subs after rotate");
  await deployExitSubsTreeFromDb(db, pair.id, config, secretsAfterRotate);
  const rotatedRow = listRelaySubscribers(db, pair.id).find((s) => s.token === newToken);
  if (!rotatedRow) throw new Error("rotated subscriber row missing");
  const { password: rotateHy2Pass } = hy2PasswordForRow(rotatedRow, secretsAfterRotate);
  phaseLog("reactivate stacks after rotate");
  await activateRelayStack("entry");
  await activateRelayStack("exit");
  phaseLog("sync exit hy2 sidecar after rotate (post-activate)");
  await adoptExitHy2AfterSubscriberMutation(db, pair.id, secretsAfterRotate, "after rotate");
  await assertExitHy2ConfigHasUser(newHy2User, "after rotate");
  await waitForHy2RelayReady();

  await hy2ProofMustFail(addToken, addToken, "old token after rotate");
  await xrayVisionProofMustFail(addToken, "old token vision after rotate");
  await hy2Proof(newHy2User, rotateHy2Pass, "after rotate");
  await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS, "original after rotate");
  await xrayVisionProof(newToken, "after rotate");
  phaseLog("after rotate vision proof ok");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after rotate");
  }

  phaseLog("delete subscriber");
  const del = await api(`/relay-pairs/${pair.id}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);
  const secretsAfterDelete = await loadPairSecrets(db, env.masterKey, pair.id);
  phaseLog("reactivate stacks after delete");
  await activateRelayStack("entry");
  await activateRelayStack("exit");
  await adoptExitHy2AfterSubscriberMutation(db, pair.id, secretsAfterDelete, "after delete");
  await waitForHy2RelayReady();

  await hy2ProofMustFail(newHy2User, newToken, "deleted subscriber");
  await xrayVisionProofMustFail(newToken, "deleted subscriber vision");
  await hy2Proof(ORIG_HY2_USER, ORIG_HY2_PASS, "original after delete");
  if (panelForeignClientsDigestFromState() !== baselinePanelForeign) {
    throw new Error("foreign panel clients changed after delete");
  }
  if (baselineFastEntry !== null) {
    if ((await remoteSha(sshExec, ENTRY, "/etc/vpn-relay/fast.json")) !== baselineFastEntry) {
      const fast = await sshExec({
        ...ENTRY,
        remoteScript: "cat /etc/vpn-relay/fast.json",
        timeoutMs: 30_000,
      });
      if (fast.stdout.split(`"${ORIG_HY2_USER}"`).length - 1 !== 1) {
        throw new Error("entry fast.json original user corrupted after delete");
      }
    }
  }

  server.stop(true);
  db.close();
  stopHostPanelStub();
  console.log("adopted-subscriber-lifecycle-check OK");
}

if (import.meta.main) {
  main()
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .finally(() => {
      stopHostPanelStub();
    });
}