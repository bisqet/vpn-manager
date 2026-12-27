#!/usr/bin/env bun
/**
 * Panel transfer SSH end-to-end harness (design §10).
 * Lab-only: TEST-NET IPs, example.test hostnames, test SSH password.
 */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { migrate } from "../../apps/server/src/db/migrate";
import { encryptVpnPassword } from "../../apps/server/src/crypto/vpnSecret";
import { hashPassword } from "../../apps/server/src/auth/password";
import { buildCopyFileToRemoteViaSsh } from "../../apps/server/src/panel/panelTransferCopy";
import {
  defaultPanelTransferDeps,
  executePanelTransfer,
  type PanelTransferDeps,
} from "../../apps/server/src/panel/panelTransfer";
import {
  configureStandbyMirror,
  syncStandbySnapshotOnce,
} from "../../apps/server/src/panel/standbySync";
import { setPrimaryPublicPanelUrl } from "../../apps/server/src/panel/panelPublicUrl";
import { getPanelControlPlane } from "../../apps/server/src/panel/controlPlaneDb";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";
import {
  buildSshExecUsingSshpass,
  requireSshpass,
  scpWithSshpass,
} from "./sshpassExec";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const COMPOSE_FILE = join(import.meta.dir, "docker-compose.yml");
const FIXTURES_HOST_ETC = join(import.meta.dir, "fixtures/host-etc");

/** Test-only root password (documented in README). */
const E2E_SSH_PASSWORD = "panel-e2e-test";
const E2E_ADMIN_USER = "panel-e2e-admin";
const E2E_ADMIN_PASS = "panel-e2e-admin-pass";
const MASTER_KEY_B64 = Buffer.alloc(32).toString("base64");
const masterKey = Uint8Array.from(Buffer.from(MASTER_KEY_B64, "base64"));

const TARGETS = {
  standby: {
    sshHost: "127.0.0.1",
    sshPort: 22211,
    panelHost: "panel-standby.example.test",
    httpsLocalPort: 12053,
    panelPort: 2053,
  },
  transfer: {
    sshHost: "127.0.0.1",
    sshPort: 22212,
    panelHost: "panel-transfer.example.test",
    httpsLocalPort: 12054,
    panelPort: 2053,
  },
} as const;

type CmdResult = { exitCode: number; stdout: string; stderr: string };

function log(msg: string) {
  console.log(`[panel-transfer-e2e] ${msg}`);
}

function fail(msg: string): never {
  throw new Error(msg);
}

async function runCmd(
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<CmdResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: opts?.cwd,
      env: { ...process.env, ...opts?.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.stderr.on("data", (c) => (stderr += c.toString()));
    const timer = opts?.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`${cmd.join(" ")} timed out`));
        }, opts.timeoutMs)
      : null;
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
  });
}

function requireDocker(): string {
  const proc = Bun.spawnSync(["bash", "-lc", "command -v docker"]);
  if (proc.exitCode !== 0) fail("docker CLI not found on PATH");
  const dockerBin = proc.stdout.toString().trim();
  let info = Bun.spawnSync([dockerBin, "info"]);
  if (info.exitCode === 0) return dockerBin;
  info = Bun.spawnSync(["sudo", dockerBin, "info"]);
  if (info.exitCode === 0) return "sudo";
  fail("docker daemon is not reachable (start dockerd or use a VM with Docker-in-Docker)");
}

function dockerCmd(docker: string): string[] {
  return docker === "sudo" ? ["sudo", "docker"] : [docker];
}

/** Panel transfer code paths expect `exitCode`; ssh2/sshpass adapters use `code`. */
function withExitCodeAlias(sshExec: SshExecFn): SshExecFn {
  return async (args) => {
    const r = await sshExec(args);
    const code = r.code;
    return Object.assign(r, { exitCode: code });
  };
}

async function compose(
  docker: string,
  args: string[],
  composeEnvFile?: string,
) {
  const composeArgs = ["compose", "-f", COMPOSE_FILE];
  if (composeEnvFile) {
    composeArgs.push("--env-file", composeEnvFile);
  }
  const res = await runCmd([...dockerCmd(docker), ...composeArgs, ...args], {
    cwd: REPO_ROOT,
    timeoutMs: 1_800_000,
  });
  if (res.exitCode !== 0) {
    fail(`docker compose ${args.join(" ")} failed:\n${res.stderr || res.stdout}`);
  }
  return res;
}

async function waitForSsh(sshExec: SshExecFn, host: string, port: number) {
  for (let attempt = 1; attempt <= 45; attempt++) {
    try {
      const r = await sshExec({
        host,
        port,
        user: "root",
        password: E2E_SSH_PASSWORD,
        remoteScript: "echo SSH_READY",
        timeoutMs: 15_000,
      });
      if (r.code === 0 && r.stdout.includes("SSH_READY")) {
        log(`SSH ready on ${host}:${port} (attempt ${attempt})`);
        return;
      }
    } catch {
      /* retry */
    }
    await Bun.sleep(2_000);
  }
  fail(`SSH not ready on ${host}:${port}`);
}

/** Copy the repo with deps so stage_code can run without reliable container→npm egress. */
async function prepareRepoMount(dest: string): Promise<string> {
  log(`Preparing repo tree copy at ${dest} (bun install + web build)…`);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  const excludes = ["--exclude", "scripts/panel-transfer-e2e"];
  try {
    const rsync = await runCmd(
      ["rsync", "-a", ...excludes, `${REPO_ROOT}/`, `${dest}/`],
      { timeoutMs: 600_000 },
    );
    if (rsync.exitCode !== 0) {
      throw new Error(rsync.stderr || "rsync failed");
    }
  } catch {
    log("rsync unavailable; falling back to cp -a (slower, includes node_modules from host)");
    await cp(REPO_ROOT, dest, { recursive: true });
  }
  const install = await runCmd(["bun", "install"], {
    cwd: dest,
    timeoutMs: 600_000,
  });
  if (install.exitCode !== 0) {
    fail(`bun install failed in repo mount:\n${install.stderr || install.stdout}`);
  }
  const build = await runCmd(["bun", "--cwd", "apps/web", "build"], {
    cwd: dest,
    timeoutMs: 600_000,
  });
  if (build.exitCode !== 0) {
    fail(`apps/web build failed in repo mount:\n${build.stderr || build.stdout}`);
  }
  return dest;
}

async function renderHostEtcDir(destDir: string): Promise<string> {
  await mkdir(destDir, { recursive: true });
  const envTemplate = await readFile(join(FIXTURES_HOST_ETC, "vpn-manager/env"), "utf8");
  await writeFile(
    join(destDir, "env"),
    envTemplate.replaceAll("__E2E_MASTER_KEY_B64__", MASTER_KEY_B64),
  );
  await cp(join(FIXTURES_HOST_ETC, "vpn-manager/start.ts"), join(destDir, "start.ts"));
  await cp(
    join(FIXTURES_HOST_ETC, "vpn-manager/vpn-manager.service"),
    join(destDir, "vpn-manager.service"),
  );
  return destDir;
}

async function stageHostPanelFiles(renderedDir: string) {
  log("Staging /etc/vpn-manager fixtures (sudo)…");
  await runCmd(["sudo", "mkdir", "-p", "/etc/vpn-manager", "/etc/systemd/system"]);
  await runCmd([
    "sudo",
    "cp",
    join(renderedDir, "env"),
    "/etc/vpn-manager/env",
  ]);
  await runCmd([
    "sudo",
    "cp",
    join(renderedDir, "start.ts"),
    "/etc/vpn-manager/start.ts",
  ]);
  await runCmd([
    "sudo",
    "chmod",
    "644",
    "/etc/vpn-manager/env",
  ]);
  await runCmd([
    "sudo",
    "chmod",
    "644",
    "/etc/vpn-manager/start.ts",
  ]);
  await runCmd([
    "sudo",
    "cp",
    join(renderedDir, "vpn-manager.service"),
    "/etc/systemd/system/vpn-manager.service",
  ]);
}

async function createLabDatabase(dbPath: string) {
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();
  const hash = await hashPassword(E2E_ADMIN_PASS);
  db.query(`INSERT INTO users (username, password_hash) VALUES (?, ?)`).run(
    E2E_ADMIN_USER,
    hash,
  );
  db.close();
}

async function upsertTargetProfile(
  dbPath: string,
  label: string,
  host: string,
  sshPort: number,
): Promise<number> {
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  const enc = await encryptVpnPassword(masterKey, E2E_SSH_PASSWORD);
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (?, ?, ?, 'root', ?, ?)`,
  ).run(label, host, sshPort, enc.ciphertext, enc.nonce);
  const row = db.query<{ id: number }, []>(`SELECT last_insert_rowid() AS id`).get();
  db.close();
  if (!row) fail("failed to insert vpn profile");
  return row.id;
}

function buildDeps(dbPath: string, sshExec: SshExecFn): PanelTransferDeps {
  const patched = withExitCodeAlias(sshExec);
  const baseCopy = buildCopyFileToRemoteViaSsh(patched);
  const copyFileToRemote: PanelTransferDeps["copyFileToRemote"] = async (args) => {
    const localPath = args.localPath;
    const st = await stat(localPath);
    if (st.size >= 5 * 1024 * 1024) {
      await scpWithSshpass({
        host: args.ssh.host,
        port: args.ssh.port,
        user: args.ssh.user,
        password: args.ssh.password,
        localPath,
        remotePath: args.remotePath,
      });
      const mode = args.mode ?? 0o600;
      const remoteQ = args.remotePath.replace(/'/g, "'\\''");
      const res = await patched({
        host: args.ssh.host,
        port: args.ssh.port,
        user: args.ssh.user,
        password: args.ssh.password,
        remoteScript: `chmod ${mode.toString(8)} '${remoteQ}'`,
        timeoutMs: 30_000,
      });
      if (res.code !== 0) throw new Error(res.stderr || "chmod after scp failed");
      return;
    }
    await baseCopy({ ...args, localPath });
    await Bun.sleep(400);
  };

  return defaultPanelTransferDeps({
    sshExec: patched,
    databasePath: dbPath,
    masterKey,
    copyFileToRemote,
    repoRoot: REPO_ROOT,
    localAppPort: 3000,
  });
}

async function verifyHttpsLogin(opts: {
  panelHost: string;
  panelPort: number;
  localHttpsPort: number;
  username: string;
  password: string;
}) {
  const origin = `https://${opts.panelHost}:${opts.panelPort}`;
  const hostHeader = `${opts.panelHost}:${opts.panelPort}`;
  const url = `https://127.0.0.1:${opts.localHttpsPort}/api/auth/login`;
  const body = JSON.stringify({ username: opts.username, password: opts.password });
  const res = await runCmd([
    "curl",
    "-sk",
    "-X",
    "POST",
    url,
    "-H",
    `Content-Type: application/json`,
    "-H",
    `Origin: ${origin}`,
    "-H",
    `Host: ${hostHeader}`,
    "-d",
    body,
  ]);
  if (res.exitCode !== 0) {
    fail(`curl login failed: ${res.stderr}`);
  }
  if (!res.stdout.includes('"username"') && !res.stdout.includes(E2E_ADMIN_USER)) {
    fail(`login response unexpected: ${res.stdout.slice(0, 400)}`);
  }
  log(`HTTPS login OK via nginx (Origin=${origin})`);
}

async function main() {
  process.env.VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME = "1";
  requireSshpass();
  const docker = requireDocker();

  const workDir = join("/tmp", `panel-transfer-e2e-${Date.now()}`);
  await mkdir(workDir, { recursive: true });
  const hostEtcDir = await renderHostEtcDir(join(workDir, "host-etc"));
  const standbyMount = await prepareRepoMount(join(workDir, "standby-tree"));
  const transferMount = await prepareRepoMount(join(workDir, "transfer-tree"));
  const composeEnvFile = join(workDir, "compose.env");
  await writeFile(
    composeEnvFile,
    [
      `PANEL_E2E_REPO_MOUNT_STANDBY=${standbyMount}`,
      `PANEL_E2E_REPO_MOUNT_TRANSFER=${transferMount}`,
      "",
    ].join("\n"),
  );
  const standbyDb = join(workDir, "standby-primary.sqlite");
  const transferDb = join(workDir, "transfer-primary.sqlite");

  log("Building and starting docker compose targets…");
  await compose(
    docker,
    ["down", "--remove-orphans", "--rmi", "local", "-v"],
    composeEnvFile,
  ).catch(() => undefined);
  await compose(docker, ["build"], composeEnvFile);
  await compose(
    docker,
    ["up", "-d", "--force-recreate", "--remove-orphans"],
    composeEnvFile,
  );

  const sshExec = buildSshExecUsingSshpass();
  const patched = withExitCodeAlias(sshExec);

  try {
    await waitForSsh(patched, TARGETS.standby.sshHost, TARGETS.standby.sshPort);
    await waitForSsh(patched, TARGETS.transfer.sshHost, TARGETS.transfer.sshPort);

    await stageHostPanelFiles(hostEtcDir);
    await createLabDatabase(standbyDb);
    const standbyProfileId = await upsertTargetProfile(
      standbyDb,
      "e2e-standby-target",
      TARGETS.standby.sshHost,
      TARGETS.standby.sshPort,
    );

    const standbyDbHandle = new Database(standbyDb);
    getPanelControlPlane(standbyDbHandle);
    setPrimaryPublicPanelUrl(
      standbyDbHandle,
      `https://${TARGETS.standby.panelHost}:${TARGETS.standby.panelPort}/`,
    );
    const standbyDeps = buildDeps(standbyDb, sshExec);

    log("Running configureStandbyMirror (real SSH)…");
    const mirror = await configureStandbyMirror(standbyDbHandle, standbyDeps, {
      targetProfileId: standbyProfileId,
      targetPanelHost: TARGETS.standby.panelHost,
      targetPanelPort: TARGETS.standby.panelPort,
      bootstrapMissingDeps: true,
      conflictStrategy: "backup_and_replace",
    });
    standbyDbHandle.close();

    if (!mirror.ok) {
      fail(
        `configureStandbyMirror: ${mirror.code} ${mirror.detail ?? ""} steps=${JSON.stringify(mirror.steps)}`,
      );
    }
    log(`configureStandbyMirror OK → ${mirror.standbyPanelUrl}`);

    const syncDb = new Database(standbyDb);
    const syncDeps = buildDeps(standbyDb, sshExec);
    log("Running syncStandbySnapshotOnce (pushDbSnapshot + WAL-safe swap)…");
    const sync = await syncStandbySnapshotOnce(syncDb, syncDeps);
    syncDb.close();
    if (!sync.ok) fail(`syncStandbySnapshotOnce: ${sync.error ?? "failed"}`);

    await verifyHttpsLogin({
      panelHost: TARGETS.standby.panelHost,
      panelPort: TARGETS.standby.panelPort,
      localHttpsPort: TARGETS.standby.httpsLocalPort,
      username: E2E_ADMIN_USER,
      password: E2E_ADMIN_PASS,
    });

    await createLabDatabase(transferDb);
    const transferProfileId = await upsertTargetProfile(
      transferDb,
      "e2e-transfer-target",
      TARGETS.transfer.sshHost,
      TARGETS.transfer.sshPort,
    );

    const transferDbHandle = new Database(transferDb);
    getPanelControlPlane(transferDbHandle);
    setPrimaryPublicPanelUrl(
      transferDbHandle,
      `https://${TARGETS.transfer.panelHost}:${TARGETS.transfer.panelPort}/`,
    );
    const transferDeps = buildDeps(transferDb, sshExec);

    log("Running executePanelTransfer (real SSH, retireSource=false)…");
    const xfer = await executePanelTransfer(transferDbHandle, transferDeps, {
      targetProfileId: transferProfileId,
      targetPanelHost: TARGETS.transfer.panelHost,
      targetPanelPort: TARGETS.transfer.panelPort,
      retireSource: false,
      bootstrapMissingDeps: true,
      conflictStrategy: "backup_and_replace",
    });
    transferDbHandle.close();

    if (!xfer.ok) {
      fail(`executePanelTransfer: ${xfer.code} ${xfer.detail ?? ""}`);
    }
    log(`executePanelTransfer OK → ${xfer.newPanelUrl}`);

    await verifyHttpsLogin({
      panelHost: TARGETS.transfer.panelHost,
      panelPort: TARGETS.transfer.panelPort,
      localHttpsPort: TARGETS.transfer.httpsLocalPort,
      username: E2E_ADMIN_USER,
      password: E2E_ADMIN_PASS,
    });

    log("All panel-transfer e2e checks passed.");
  } finally {
    log("Tearing down compose…");
    await compose(docker, ["down", "-v"], composeEnvFile).catch(() => undefined);
  }
}

main().catch(async (e) => {
  console.error(`[panel-transfer-e2e] FAIL:`, e instanceof Error ? e.message : e);
  try {
    const docker = "sudo";
    await compose(docker, ["down", "-v"]);
  } catch {
    /* ignore */
  }
  process.exit(1);
});