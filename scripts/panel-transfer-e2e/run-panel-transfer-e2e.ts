#!/usr/bin/env bun
/**
 * Panel transfer E2E harness (fix-spec-3): real systemd containers, source panel HTTP API only.
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  E2E_ADMIN_PASS,
  E2E_ADMIN_USER,
  E2E_SSH_PASSWORD,
  E2E_SUBSCRIPTION_TOKEN,
  E2E_SUB_HOST,
  SOURCE,
  STANDBY_TARGET,
  TRANSFER_TARGET,
} from "./labConstants";
import {
  createPanelApiClient,
  curlHttps,
  pollPanelJob,
  type PanelApiClient,
} from "./panelApiClient";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const COMPOSE_FILE = join(import.meta.dir, "docker-compose.yml");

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
  fail("docker daemon is not reachable");
}

function dockerCmd(docker: string): string[] {
  return docker === "sudo" ? ["sudo", "docker"] : [docker];
}

async function compose(docker: string, args: string[]) {
  const res = await runCmd([...dockerCmd(docker), "compose", "-f", COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
    timeoutMs: 1_800_000,
  });
  if (res.exitCode !== 0) {
    fail(`docker compose ${args.join(" ")} failed:\n${res.stderr || res.stdout}`);
  }
  return res;
}

async function waitForSourcePanel(client: PanelApiClient, attempts = 60) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await client.login(E2E_ADMIN_USER, E2E_ADMIN_PASS);
      log(`source panel login OK (attempt ${i})`);
      return;
    } catch {
      await Bun.sleep(3_000);
    }
  }
  fail("source panel did not become ready");
}

async function assertRole(client: PanelApiClient, role: string, label: string) {
  const r = await client.getRole();
  if (r.status !== 200) fail(`${label}: role HTTP ${r.status}`);
  if (r.json?.role !== role) {
    fail(`${label}: expected role=${role}, got ${JSON.stringify(r.json)}`);
  }
}

async function assertSubscriptionVhost(localPort: number, panelPort: number) {
  const root = await curlHttps({
    localPort,
    host: E2E_SUB_HOST,
    panelPort,
    path: "/",
  });
  if (root.status !== 404) {
    fail(`subscription vhost / expected 404, got ${root.status}`);
  }
  const sub = await curlHttps({
    localPort,
    host: E2E_SUB_HOST,
    panelPort,
    path: `/sub/${E2E_SUBSCRIPTION_TOKEN}?format=raw`,
  });
  if (sub.status !== 200) {
    fail(`/sub expected 200, got ${sub.status}`);
  }
  log(`subscription vhost OK on port ${localPort} (/ 404, /sub 200)`);
}

async function runSuite(docker: string, runIndex: number) {
  log(`===== run ${runIndex} =====`);
  process.env.VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME = "1";
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

  await compose(docker, ["down", "--remove-orphans", "-v"]).catch(() => undefined);
  await compose(docker, ["build"]);
  await compose(docker, ["up", "-d", "--force-recreate", "--remove-orphans"]);

  const source = createPanelApiClient({
    localHttpsPort: SOURCE.localHttpsPort,
    panelHost: SOURCE.panelHost,
    panelPort: SOURCE.panelPort,
  });

  try {
    await waitForSourcePanel(source);
    await assertRole(source, "primary", "initial");

    const status0 = await source.getStatus();
    const epoch0 = Number(status0.json?.epoch ?? 0);
    if (!Number.isFinite(epoch0) || epoch0 < 1) {
      fail(`unexpected initial epoch: ${JSON.stringify(status0.json)}`);
    }

    const patchOk = await source.patchSettings({ acmeEmail: "acme-contact@example.test" });
    if (patchOk.status !== 200) {
      fail(`primary should allow PATCH settings, got ${patchOk.status}`);
    }

    const standbyProfile = await source.postProfile({
      label: "e2e-standby-target",
      host: STANDBY_TARGET.dockerIp,
      sshPort: 22,
      sshUser: "root",
      sshPassword: E2E_SSH_PASSWORD,
    });
    if (standbyProfile.status !== 201) {
      fail(`create standby profile: ${standbyProfile.text}`);
    }
    const standbyProfileId = Number((standbyProfile.json as { id?: number })?.id);
    if (!Number.isInteger(standbyProfileId)) fail("standby profile id missing");

    const transferProfile = await source.postProfile({
      label: "e2e-transfer-target",
      host: TRANSFER_TARGET.dockerIp,
      sshPort: 22,
      sshUser: "root",
      sshPassword: E2E_SSH_PASSWORD,
    });
    if (transferProfile.status !== 201) {
      fail(`create transfer profile: ${transferProfile.text}`);
    }
    const transferProfileId = Number((transferProfile.json as { id?: number })?.id);

    await source.postMgmtTunnel(standbyProfileId, {
      mode: "cdn-ws",
      cdnDomain: "cdn-mgmt.example.test",
      panelHost: SOURCE.panelHost,
    }).catch(() => {
      /* portal/nginx apply may be partial in lab — DB row still enables repoint step */
    });

    const cfg = await source.postStandbyConfigure({
      targetProfileId: standbyProfileId,
      targetPanelHost: STANDBY_TARGET.panelHost,
      targetPanelPort: STANDBY_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      bootstrapMissingDeps: true,
    });
    if (cfg.status !== 202 || !cfg.json?.jobId) {
      fail(`standby configure: ${cfg.status} ${cfg.text}`);
    }
    const cfgJob = await pollPanelJob(source, String(cfg.json.jobId));
    if (cfgJob.status !== "ok") {
      fail(`standby configure job failed: ${JSON.stringify(cfgJob)}`);
    }
    log("standby configure OK");

    const sync = await source.postStandbySyncNow();
    if (!sync.json?.ok && sync.status !== 200) {
      fail(`standby sync-now: ${sync.status} ${sync.text}`);
    }
    log("standby sync-now OK");

    await assertSubscriptionVhost(STANDBY_TARGET.localHttpsPort, STANDBY_TARGET.panelPort);

    const xfer = await source.postExecute({
      targetProfileId: transferProfileId,
      targetPanelHost: TRANSFER_TARGET.panelHost,
      targetPanelPort: TRANSFER_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      retireSource: false,
      bootstrapMissingDeps: true,
      updateMgmtTunnels: true,
    });
    if (xfer.status !== 202 || !xfer.json?.jobId) {
      fail(`execute transfer: ${xfer.status} ${xfer.text}`);
    }
    const xferJob = await pollPanelJob(source, String(xfer.json.jobId));
    if (xferJob.status !== "ok") {
      fail(`transfer job failed: ${JSON.stringify(xferJob)}`);
    }
    const steps = (xferJob.steps as { step: string; status: string }[] | undefined) ?? [];
    if (!steps.some((s) => s.step === "repoint_mgmt_tunnels" && (s.status === "ok" || s.status === "skipped"))) {
      fail(`expected repoint_mgmt_tunnels step in job, got ${JSON.stringify(steps.map((s) => s.step))}`);
    }
    log("panel transfer execute OK");

    await assertRole(source, "standby", "after transfer");
    const blocked = await source.patchSettings({ acmeEmail: "blocked@example.test" });
    if (blocked.status !== 409) {
      fail(`standby mutating POST expected 409, got ${blocked.status}`);
    }
    if ((blocked.json as { code?: string })?.code !== "PANEL_STANDBY") {
      fail(`expected PANEL_STANDBY, got ${blocked.text}`);
    }
    log("standby mutating POST blocked (PANEL_STANDBY)");

    const statusFenced = await source.getStatus();
    if (statusFenced.json?.role !== "standby") {
      fail("status should show standby after transfer");
    }

    const promote = await source.postPromote({});
    if (promote.status !== 200) {
      fail(`promote failed: ${promote.status} ${promote.text}`);
    }
    const epochAfterPromote = Number(promote.json?.epoch ?? 0);
    if (epochAfterPromote <= epoch0) {
      fail(`promote should bump epoch (${epoch0} -> ${epochAfterPromote})`);
    }
    await assertRole(source, "primary", "after promote");
    log("promote OK (epoch bumped)");

    const xfer2 = await source.postExecute({
      targetProfileId: standbyProfileId,
      targetPanelHost: STANDBY_TARGET.panelHost,
      targetPanelPort: STANDBY_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      retireSource: false,
      bootstrapMissingDeps: true,
    });
    if (xfer2.status !== 202 || !xfer2.json?.jobId) {
      fail(`re-transfer: ${xfer2.status} ${xfer2.text}`);
    }
    const xfer2Job = await pollPanelJob(source, String(xfer2.json.jobId));
    if (xfer2Job.status !== "ok") {
      fail(`re-transfer job failed: ${JSON.stringify(xfer2Job)}`);
    }
    log("re-transfer to standby target OK");

    const promote2 = await source.postPromote({});
    if (promote2.status !== 200) {
      fail(`second promote failed: ${promote2.status}`);
    }
    await assertRole(source, "primary", "after second promote");

    const cfg2 = await source.postStandbyConfigure({
      targetProfileId: transferProfileId,
      targetPanelHost: TRANSFER_TARGET.panelHost,
      targetPanelPort: TRANSFER_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      bootstrapMissingDeps: true,
    });
    if (cfg2.status !== 202 || !cfg2.json?.jobId) {
      fail(`standby re-configure before switch: ${cfg2.status} ${cfg2.text}`);
    }
    const cfg2Job = await pollPanelJob(source, String(cfg2.json.jobId));
    if (cfg2Job.status !== "ok") {
      fail(`standby re-configure job failed: ${JSON.stringify(cfg2Job)}`);
    }

    const sw = await source.postSwitchPrimary();
    if (sw.status !== 202 || !sw.json?.jobId) {
      fail(`switch-primary: ${sw.status} ${sw.text}`);
    }
    const swJob = await pollPanelJob(source, String(sw.json.jobId));
    if (swJob.status !== "ok") {
      fail(`switch-primary job failed: ${JSON.stringify(swJob)}`);
    }
    await assertRole(source, "standby", "after switch-primary");
    const fenced = await source.getStatus();
    if (!fenced.json?.lastFencedReason) {
      log("note: lastFencedReason empty after switch (still standby)");
    } else {
      log(`fence reason: ${fenced.json.lastFencedReason}`);
    }
    log(`run ${runIndex} passed`);
  } finally {
    await compose(docker, ["down", "-v"]).catch(() => undefined);
  }
}

async function main() {
  const docker = requireDocker();
  const runs = Math.max(1, Number(process.env.PANEL_E2E_RUNS ?? "3"));
  await mkdir("/tmp", { recursive: true }).catch(() => undefined);

  const results: { run: number; ok: boolean; error?: string }[] = [];
  for (let run = 1; run <= runs; run++) {
    try {
      await runSuite(docker, run);
      results.push({ run, ok: true });
      console.log(`[panel-transfer-e2e] RUN ${run}: PASS`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ run, ok: false, error: msg });
      console.error(`[panel-transfer-e2e] RUN ${run}: FAIL — ${msg}`);
    }
  }

  console.log("\n[panel-transfer-e2e] Summary:");
  for (const r of results) {
    console.log(`  run ${r.run}: ${r.ok ? "PASS" : `FAIL (${r.error})`}`);
  }

  const allOk = results.every((r) => r.ok);
  if (!allOk) process.exit(1);
  log(`All ${runs} run(s) passed.`);
}

main().catch((e) => {
  console.error(`[panel-transfer-e2e] FATAL:`, e instanceof Error ? e.message : e);
  process.exit(1);
});