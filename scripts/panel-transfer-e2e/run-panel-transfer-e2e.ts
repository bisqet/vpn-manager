#!/usr/bin/env bun
/**
 * Panel transfer E2E harness: real systemd containers, source panel HTTP API + target probes.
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
  E2E_WEB_BASE_SLUG,
  NGINX_TLS_PORT,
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
import { buildSshExecUsingSshpass } from "./sshpassExec";
import { renderRemoteSshBannerWaitScript } from "../../apps/server/src/panel/repointMgmtTunnels";
import type { DecodedSshCredential } from "../../apps/server/src/vpn/sshCredential";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const E2E_SSH_CREDENTIAL: DecodedSshCredential = { kind: "password", password: E2E_SSH_PASSWORD };
const COMPOSE_FILE = join(import.meta.dir, "docker-compose.yml");
const COMPOSE_LOG_FILE = join(import.meta.dir, "panel-transfer-e2e-compose.log");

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

const CONTAINER_SERVICES = ["source-panel", "standby-target", "transfer-target"] as const;

async function composeExec(
  docker: string,
  service: string,
  shellCommand: string,
  timeoutMs = 120_000,
): Promise<CmdResult> {
  return runCmd(
    [...dockerCmd(docker), "compose", "-f", COMPOSE_FILE, "exec", "-T", service, "bash", "-lc", shellCommand],
    { cwd: REPO_ROOT, timeoutMs },
  );
}

async function dumpFailureDiagnostics(docker: string) {
  const mgmtConfigDump = `set +e
if [ -f /etc/vpn-manager/panel-identity.json ]; then
  echo "=== /etc/vpn-manager/panel-identity.json ==="
  cat /etc/vpn-manager/panel-identity.json
else
  echo "=== panel-identity.json missing (nginx fallback) ==="
fi
for f in /etc/vpn-manager-mgmt/portal.json /etc/vpn-manager-mgmt/bridge.json; do
  if [ ! -f "$f" ]; then continue; fi
  echo "=== $f ==="
  CFG="$f" python3 -c "import json, os; data=json.load(open(os.environ['CFG']));
out=data.get('outbounds') or []
for o in out:
  tag=o.get('tag')
  if tag=='local-ssh':
    print('bridge dial address:', o.get('settings',{}).get('address'), 'port:', o.get('settings',{}).get('port'))
  if tag=='tunnel':
    print('bridge tunnel outbound:', json.dumps(o.get('settings')))
inb=data.get('inbounds') or []
for i in inb:
  print('portal listen port:', i.get('port'))"
  CFG="$f" python3 -c "import json, os; data=json.load(open(os.environ['CFG'])); print('routing:', json.dumps(data.get('routing'), indent=2)); [print('local-ssh settings:', json.dumps(o.get('settings'), indent=2)) for o in (data.get('outbounds') or []) if o.get('tag')=='local-ssh']"
done
for logf in /var/log/vpn-manager-mgmt-portal.log /var/log/vpn-manager-mgmt-bridge.log; do
  if [ -f "$logf" ]; then echo "=== tail $logf ==="; tail -80 "$logf"; fi
done`;
  for (const service of CONTAINER_SERVICES) {
    for (const unit of [
      "panel-e2e-bootstrap.service",
      "nginx.service",
      "vpn-manager.service",
      "vpn-manager-mgmt-portal.service",
      "vpn-manager-mgmt-bridge.service",
    ]) {
      const journal = await composeExec(
        docker,
        service,
        `set +e
journalctl -u ${unit} -n 80 --no-pager 2>&1
systemctl status ${unit} --no-pager -l -n 40 2>&1
if [ -f /var/log/syslog ]; then grep -E '${unit.replace(/'/g, `'\\''`)}|vpn-manager-mgmt|xray' /var/log/syslog | tail -40 || true; fi`,
        60_000,
      );
      log(`--- ${service} ${unit} ---\n${(journal.stdout || journal.stderr).slice(-4000)}`);
    }
    const cfg = await composeExec(docker, service, mgmtConfigDump, 60_000);
    if (cfg.stdout.trim() || cfg.stderr.trim()) {
      log(`--- ${service} mgmt xray config ---\n${(cfg.stdout || cfg.stderr).slice(-4000)}`);
    }
    const nginx = await composeExec(docker, service, "nginx -t 2>&1 || true", 30_000);
    log(`--- ${service} nginx -t ---\n${(nginx.stdout || nginx.stderr).trim()}`);
  }
  await dumpComposeLogs(docker).catch(() => undefined);
}

const MGMT_REALITY_PORT = 24443;

async function assertMgmtBridgeReadyForTunnel(
  docker: string,
  panelHost: string,
): Promise<void> {
  const escHost = panelHost.replace(/'/g, "'\\''");
  const res = await composeExec(
    docker,
    "standby-target",
    `set -euo pipefail
getent hosts '${escHost}'
test -f /etc/vpn-manager-mgmt/bridge.json
xray run -test -c /etc/vpn-manager-mgmt/bridge.json
if command -v nc >/dev/null 2>&1; then
  nc -z -w 3 '${escHost}' ${MGMT_REALITY_PORT}
else
  { exec 3<>/dev/tcp/${escHost}/${MGMT_REALITY_PORT}; } 2>/dev/null || { echo "REALITY_TCP_CLOSED"; exit 1; }
  exec 3<&-
fi
systemctl is-active vpn-manager-mgmt-bridge.service
ss -H -tn state established 2>/dev/null | grep -E ':${MGMT_REALITY_PORT}|:22' || true
echo BRIDGE_PREFLIGHT_OK`,
    90_000,
  );
  if (res.exitCode !== 0 || !res.stdout.includes("BRIDGE_PREFLIGHT_OK")) {
    fail(
      `standby mgmt bridge cannot reach ${panelHost}:${MGMT_REALITY_PORT}: ${(res.stderr || res.stdout).slice(0, 1200)}`,
    );
  }
  log(`standby mgmt bridge preflight OK (panel ${panelHost}:${MGMT_REALITY_PORT})`);
}

async function waitForBridgeRealityEstablished(docker: string, maxWaitMs = 90_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const res = await composeExec(
      docker,
      "standby-target",
      `ss -H -tn state established 2>/dev/null | grep -qE ':${MGMT_REALITY_PORT}([[:space:]]|$)' && echo REALITY_ESTABLISHED || exit 1`,
      15_000,
    );
    if (res.exitCode === 0 && res.stdout.includes("REALITY_ESTABLISHED")) {
      log("standby mgmt bridge has established Reality connection to panel");
      return;
    }
    await Bun.sleep(2_000);
  }
  fail(`standby mgmt bridge never established outbound Reality tunnel within ${maxWaitMs}ms`);
}

async function fetchMgmtTunnelLocalPort(
  client: PanelApiClient,
  profileId: number,
): Promise<number> {
  const r = await client.request(`/profiles/${profileId}/mgmt-tunnel`);
  if (r.status !== 200) {
    fail(`GET mgmt tunnel: HTTP ${r.status} ${r.text.slice(0, 400)}`);
  }
  const localPort = Number(
    (r.json as { tunnel?: { localPort?: number } } | null)?.tunnel?.localPort,
  );
  if (!Number.isFinite(localPort) || localPort < 1) {
    fail(`GET mgmt tunnel missing localPort: ${r.text.slice(0, 400)}`);
  }
  return localPort;
}

async function probeSshBannerInContainer(
  docker: string,
  composeService: string,
  localPort: number,
): Promise<boolean> {
  const res = await composeExec(
    docker,
    composeService,
    renderRemoteSshBannerWaitScript(localPort),
    90_000,
  );
  return res.exitCode === 0 && res.stdout.includes("BANNER_OK");
}

async function waitForMgmtTunnelBanner(
  docker: string,
  composeService: string,
  localPort: number,
  label: string,
  maxWaitMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await probeSshBannerInContainer(docker, composeService, localPort)) {
      log(`${label}: mgmt tunnel SSH banner OK on :${localPort}`);
      return;
    }
    await Bun.sleep(2_500);
  }
  const portCheck = await composeExec(
    docker,
    composeService,
    `ss -ltn | grep -E ':${localPort}\\b' || echo NO_LISTEN`,
    15_000,
  );
  fail(
    `${label}: SSH banner not seen on panel 127.0.0.1:${localPort} within ${maxWaitMs}ms (listen=${(portCheck.stdout || portCheck.stderr).trim().slice(0, 200)})`,
  );
}

async function waitForBridgeRepointOkOnNode(
  nodeSshPort: number,
  label: string,
  maxWaitMs = 60_000,
): Promise<void> {
  const ssh = buildSshExecUsingSshpass();
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const res = await ssh({
      host: "127.0.0.1",
      port: nodeSshPort,
      user: "root",
      credential: E2E_SSH_CREDENTIAL,
      remoteScript: `set -euo pipefail
shopt -s nullglob
for f in /etc/vpn-manager-mgmt/repoint-*.status; do
  if grep -q 'BRIDGE_REPOINT_OK' "$f" 2>/dev/null; then
    echo "REPOINT_OK file=$f"
    exit 0
  fi
done
exit 1`,
      timeoutMs: 15_000,
    });
    if (res.code === 0 && res.stdout.includes("REPOINT_OK")) {
      log(`${label}: bridge repoint status OK (${res.stdout.trim().slice(0, 120)})`);
      return;
    }
    await Bun.sleep(1_000);
  }
  fail(`${label}: bridge repoint status BRIDGE_REPOINT_OK not seen within ${maxWaitMs}ms`);
}

async function assertBridgePanelHostOnNode(
  nodeSshPort: number,
  expectedPanelHost: string,
  label: string,
  opts?: { waitRepointStatus?: boolean },
): Promise<void> {
  if (opts?.waitRepointStatus) {
    await waitForBridgeRepointOkOnNode(nodeSshPort, label);
  }
  const ssh = buildSshExecUsingSshpass();
  const res = await ssh({
    host: "127.0.0.1",
    port: nodeSshPort,
    user: "root",
    credential: E2E_SSH_CREDENTIAL,
    remoteScript: `set -euo pipefail
grep -F '${expectedPanelHost.replace(/'/g, "'\\''")}' /etc/vpn-manager-mgmt/bridge.json
echo BRIDGE_HOST_OK`,
    timeoutMs: 60_000,
  });
  if (res.code !== 0 || !res.stdout.includes("BRIDGE_HOST_OK")) {
    fail(
      `${label}: bridge.json should dial ${expectedPanelHost}: ${(res.stderr || res.stdout).slice(0, 400)}`,
    );
  }
  log(`${label}: bridge.json panel host OK (${expectedPanelHost})`);
}

function requireTransferSteps(
  steps: { step: string; status: string }[],
  label: string,
): void {
  const repoint = steps.find((s) => s.step === "repoint_mgmt_tunnels");
  if (!repoint || repoint.status !== "ok") {
    fail(`${label}: repoint_mgmt_tunnels must be ok, got ${JSON.stringify(repoint)}`);
  }
  const stage = steps.find((s) => s.step === "stage_code");
  if (!stage || stage.status !== "ok") {
    fail(`${label}: stage_code must be ok, got ${JSON.stringify(stage)}`);
  }
}

async function dumpComposeLogs(docker: string) {
  const res = await runCmd(
    [...dockerCmd(docker), "compose", "-f", COMPOSE_FILE, "logs", "--no-color", "--timestamps"],
    { cwd: REPO_ROOT, timeoutMs: 120_000 },
  );
  const body = `${res.stdout}\n${res.stderr}`.trim();
  if (body) {
    await Bun.write(COMPOSE_LOG_FILE, `${body}\n`);
    log(`wrote compose logs to ${COMPOSE_LOG_FILE}`);
  }
}

async function waitForSourcePanelBootstrap(docker: string, timeoutMs = 600_000) {
  const start = Date.now();
  let lastDetail = "";
  while (Date.now() - start < timeoutMs) {
    const boot = await composeExec(
      docker,
      "source-panel",
      `set -euo pipefail
systemctl is-active panel-e2e-bootstrap.service
systemctl is-active nginx.service
systemctl is-active vpn-manager.service
test -f /var/lib/vpn-manager/vpn-manager.sqlite`,
      60_000,
    );
    if (boot.exitCode === 0) {
      try {
        const probe = await curlHttps({
          localPort: SOURCE.localHttpsPort,
          host: SOURCE.panelHost,
          tlsPort: SOURCE.panelPort,
          path: `/${E2E_WEB_BASE_SLUG}/`,
        });
        if (probe.status >= 200 && probe.status < 500) {
          log(`source-panel bootstrap + HTTPS probe OK (HTTP ${probe.status})`);
          return;
        }
        lastDetail = `HTTPS probe HTTP ${probe.status}`;
      } catch (e) {
        lastDetail = e instanceof Error ? e.message : String(e);
      }
    } else {
      lastDetail = (boot.stderr || boot.stdout).trim().slice(0, 400);
    }
    const elapsed = Math.round((Date.now() - start) / 1000);
    if (elapsed > 0 && elapsed % 30 === 0) {
      log(`source-panel not ready yet (${elapsed}s): ${lastDetail}`);
    }
    await Bun.sleep(3_000);
  }
  const status = await composeExec(
    docker,
    "source-panel",
    `systemctl status panel-e2e-bootstrap.service nginx.service vpn-manager.service --no-pager -l -n 30
journalctl -u panel-e2e-bootstrap.service -n 40 --no-pager 2>&1 || true`,
    120_000,
  );
  fail(
    `source-panel bootstrap did not finish: ${lastDetail}\n${(status.stdout || status.stderr).slice(0, 2500)}`,
  );
}

async function waitForPanelLogin(client: PanelApiClient, label: string, attempts = 60) {
  let lastErr = "unknown";
  for (let i = 1; i <= attempts; i++) {
    try {
      await client.login(E2E_ADMIN_USER, E2E_ADMIN_PASS);
      log(`${label} panel login OK (attempt ${i})`);
      return;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      if (i % 10 === 0) {
        log(`${label} panel not ready (attempt ${i}): ${lastErr}`);
      }
      await Bun.sleep(3_000);
    }
  }
  fail(`${label} panel did not become ready: ${lastErr}`);
}

async function assertRole(client: PanelApiClient, role: string, label: string) {
  const r = await client.getRole();
  if (r.status !== 200) fail(`${label}: role HTTP ${r.status}`);
  if (r.json?.role !== role) {
    fail(`${label}: expected role=${role}, got ${JSON.stringify(r.json)}`);
  }
  const epoch = Number(r.json?.epoch ?? NaN);
  if (!Number.isFinite(epoch) || epoch < 1) {
    fail(`${label}: invalid epoch in role response ${JSON.stringify(r.json)}`);
  }
  const isPrimary = r.json?.isPrimary;
  if (role === "primary" && isPrimary !== true) {
    fail(`${label}: expected isPrimary=true, got ${JSON.stringify(r.json)}`);
  }
  if (role === "standby" && isPrimary !== false) {
    fail(`${label}: expected isPrimary=false, got ${JSON.stringify(r.json)}`);
  }
}

async function assertStandbyFence(client: PanelApiClient, label: string) {
  const blocked = await client.patchSettings({ acmeEmail: `fence-${Date.now()}@example.test` });
  if (blocked.status !== 409) {
    fail(`${label}: standby mutating PATCH expected 409, got ${blocked.status}`);
  }
  if ((blocked.json as { code?: string })?.code !== "PANEL_STANDBY") {
    fail(`${label}: expected PANEL_STANDBY, got ${blocked.text}`);
  }
  log(`${label}: mutating PATCH blocked (PANEL_STANDBY)`);
}

async function assertSubscriptionVhost(localPort: number) {
  const root = await curlHttps({
    localPort,
    host: E2E_SUB_HOST,
    tlsPort: NGINX_TLS_PORT,
    path: "/",
  });
  if (root.status !== 404) {
    fail(`subscription vhost / expected 404, got ${root.status}`);
  }
  const sub = await curlHttps({
    localPort,
    host: E2E_SUB_HOST,
    tlsPort: NGINX_TLS_PORT,
    path: `/sub/${E2E_SUBSCRIPTION_TOKEN}?format=raw`,
  });
  if (sub.status !== 200) {
    fail(`/sub expected 200, got ${sub.status}`);
  }
  log(`subscription vhost OK on published :${localPort} -> nginx ${NGINX_TLS_PORT} (/ 404, /sub 200)`);
}

function targetPanelClient(target: typeof STANDBY_TARGET) {
  return createPanelApiClient({
    localHttpsPort: target.localHttpsPort,
    panelHost: target.panelHost,
    panelPort: target.panelPort,
  });
}

function expectedPrimaryPublicPanelUrl(panelHost: string, panelPort: number): string {
  const portSegment = panelPort === NGINX_TLS_PORT ? "" : `:${panelPort}`;
  return `https://${panelHost}${portSegment}/${E2E_WEB_BASE_SLUG}/`;
}

async function assertPrimaryPublicPanelUrlOnHost(
  docker: string,
  composeService: string,
  expectedUrl: string,
  label: string,
): Promise<void> {
  const esc = expectedUrl.replace(/'/g, "'\\''");
  const res = await composeExec(
    docker,
    composeService,
    `set +e
url=$(sqlite3 /var/lib/vpn-manager/vpn-manager.sqlite "SELECT primary_public_panel_url FROM panel_control_plane WHERE id=1")
if [ "$url" = '${esc}' ]; then
  echo PRIMARY_URL_OK
  exit 0
fi
echo "PRIMARY_URL_MISMATCH expected='${esc}' actual='$url'"
exit 1`,
    30_000,
  );
  if (res.exitCode !== 0 || !res.stdout.includes("PRIMARY_URL_OK")) {
    const mismatch = res.stdout.includes("PRIMARY_URL_MISMATCH")
      ? res.stdout.trim()
      : (res.stderr || res.stdout).trim();
    fail(`${label}: primary_public_panel_url expected ${expectedUrl}; ${mismatch.slice(0, 400)}`);
  }
  log(`${label}: primary_public_panel_url OK (${expectedUrl})`);
}

async function bootstrapMgmtBridgeOnTarget(
  inlineScript: string,
  target: { sshPort: number },
): Promise<void> {
  const ssh = buildSshExecUsingSshpass();
  const res = await ssh({
    host: "127.0.0.1",
    port: target.sshPort,
    user: "root",
    credential: E2E_SSH_CREDENTIAL,
    remoteScript: inlineScript,
    timeoutMs: 600_000,
  });
  if (res.code !== 0) {
    fail(
      `mgmt bridge bootstrap failed: exit ${res.code} ${(res.stderr || res.stdout).slice(0, 600)}`,
    );
  }
}

async function requireCdnWsMgmtTunnel(
  client: PanelApiClient,
  profileId: number,
): Promise<void> {
  const mgmt = await client.postMgmtTunnel(profileId, {
    mode: "cdn-ws",
    cdnDomain: "cdn.example.test",
    panelHost: SOURCE.panelHost,
  });
  if (mgmt.status !== 200) {
    fail(`cdn-ws mgmt tunnel POST: HTTP ${mgmt.status} ${mgmt.text.slice(0, 400)}`);
  }
  const tunnel = (mgmt.json as { tunnel?: { mode?: string } } | null)?.tunnel;
  if (tunnel?.mode !== "cdn-ws") {
    fail(`cdn-ws mgmt tunnel expected cdn-ws, got ${tunnel?.mode}`);
  }
  const nginxConfigured = (mgmt.json as { nginxConfigured?: boolean })?.nginxConfigured;
  if (nginxConfigured !== true) {
    const nginxError = (mgmt.json as { nginxError?: string })?.nginxError;
    fail(`cdn-ws tunnel nginx apply failed: ${nginxError ?? mgmt.text.slice(0, 400)}`);
  }
  log("cdn-ws mgmt tunnel POST OK (nginx snippet applied on source)");
}

async function assertNginxIncludeDirsClean(
  docker: string,
  service: string,
  label: string,
): Promise<void> {
  const res = await composeExec(
    docker,
    service,
    `set -euo pipefail
shopt -s nullglob
bad=0
for f in /etc/nginx/sites-enabled/*.bak* /etc/nginx/sites-enabled/*.vpn-manager*.bak* /etc/nginx/conf.d/*.bak* /etc/nginx/conf.d/*.vpn-manager*.bak*; do
  echo "unexpected backup artifact: $f" >&2
  bad=1
done
nginx -t 2>&1
if [ "$bad" != 0 ]; then exit 1; fi
echo NGINX_INCLUDE_CLEAN=1`,
    60_000,
  );
  if (res.exitCode !== 0 || !res.stdout.includes("NGINX_INCLUDE_CLEAN=1")) {
    fail(
      `${label}: nginx include dirs must have no vpn-manager backup artifacts and nginx -t must pass: ${(res.stderr || res.stdout).slice(0, 800)}`,
    );
  }
  log(`${label}: nginx -t OK, no backup files in include dirs`);
}

async function requireMgmtTunnelForRepoint(
  client: PanelApiClient,
  profileId: number,
): Promise<{ localPort: number }> {
  const mgmt = await client.postMgmtTunnel(profileId, {
    mode: "vless-reality",
    panelHost: SOURCE.panelHost,
  });
  if (mgmt.status !== 200) {
    fail(`mgmt tunnel POST: HTTP ${mgmt.status} ${mgmt.text.slice(0, 400)}`);
  }
  const tunnel = (mgmt.json as { tunnel?: { profileId?: number; mode?: string } } | null)?.tunnel;
  if (!tunnel?.profileId) {
    fail(`mgmt tunnel POST missing tunnel row: ${mgmt.text.slice(0, 400)}`);
  }
  if (tunnel.profileId !== profileId) {
    fail(`mgmt tunnel profileId mismatch: expected ${profileId}, got ${tunnel.profileId}`);
  }
  if (tunnel.mode !== "vless-reality") {
    fail(`mgmt tunnel expected vless-reality, got ${tunnel.mode}`);
  }
  const portalApplied = (mgmt.json as { portalApply?: { applied?: boolean } })?.portalApply?.applied;
  if (portalApplied !== true) {
    fail(`mgmt tunnel portal not applied: ${mgmt.text.slice(0, 400)}`);
  }
  const inlineScript = (mgmt.json as { inlineScript?: string }).inlineScript;
  if (!inlineScript?.includes("vpn-manager-mgmt-bridge.service")) {
    fail("mgmt tunnel POST missing inline bridge bootstrap script");
  }
  await bootstrapMgmtBridgeOnTarget(inlineScript, STANDBY_TARGET);
  const localPort = Number(
    (mgmt.json as { tunnel?: { localPort?: number } } | null)?.tunnel?.localPort,
  );
  if (!Number.isFinite(localPort) || localPort < 1) {
    fail(`mgmt tunnel missing localPort: ${mgmt.text.slice(0, 400)}`);
  }
  log("mgmt tunnel POST OK (vless-reality + bridge on standby target)");
  return { localPort };
}

async function runSuite(docker: string, runIndex: number) {
  log(`===== run ${runIndex} =====`);
  process.env.VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME = "1";
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

  await compose(docker, ["down", "--remove-orphans", "-v"]).catch(() => undefined);
  await compose(docker, ["build"]);
  await compose(docker, ["up", "-d", "--force-recreate", "--remove-orphans"]);
  await waitForSourcePanelBootstrap(docker);

  const source = createPanelApiClient({
    localHttpsPort: SOURCE.localHttpsPort,
    panelHost: SOURCE.panelHost,
    panelPort: SOURCE.panelPort,
  });

  try {
    await waitForPanelLogin(source, "source");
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

    await requireCdnWsMgmtTunnel(source, transferProfileId);

    const mgmtTunnel = await requireMgmtTunnelForRepoint(source, standbyProfileId);
    let tunnelLocalPort = mgmtTunnel.localPort;
    await waitForBridgeRealityEstablished(docker, 90_000);
    await waitForMgmtTunnelBanner(
      docker,
      "source-panel",
      tunnelLocalPort,
      "after tunnel bootstrap",
      120_000,
    );

    const pfStandby = await source.postPreflight({
      targetProfileId: standbyProfileId,
      targetPanelHost: STANDBY_TARGET.panelHost,
      targetPanelPort: STANDBY_TARGET.panelPort,
    });
    if (pfStandby.status !== 200) {
      fail(`standby preflight HTTP ${pfStandby.status}: ${pfStandby.text.slice(0, 500)}`);
    }
    const failedPf = (
      (pfStandby.json as { checks?: { id: string; status: string; detail?: string }[] } | null)
        ?.checks ?? []
    ).filter((c) => c.status === "fail" && c.id !== "existing_panel");
    if (!(pfStandby.json as { ok?: boolean })?.ok || failedPf.length > 0) {
      fail(`standby preflight failed: ${JSON.stringify(failedPf.length ? failedPf : pfStandby.json)}`);
    }

    const primaryPanelUrl = `https://${SOURCE.panelHost}/${E2E_WEB_BASE_SLUG}/`;
    const cfg = await source.postStandbyConfigure({
      targetProfileId: standbyProfileId,
      targetPanelHost: STANDBY_TARGET.panelHost,
      targetPanelPort: STANDBY_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      bootstrapMissingDeps: true,
      primaryPanelUrl,
    });
    if (cfg.status !== 202 || !cfg.json?.jobId) {
      fail(`standby configure: ${cfg.status} ${cfg.text}`);
    }
    const cfgJob = await pollPanelJob(source, String(cfg.json.jobId));
    if (cfgJob.status !== "ok") {
      const detail = (cfgJob as { errorDetail?: string }).errorDetail;
      fail(
        `standby configure job failed: ${detail ? `${detail} — ` : ""}${JSON.stringify(cfgJob)}`,
      );
    }
    log("standby configure OK");

    const sync = await source.postStandbySyncNow();
    if (sync.status !== 202 || !sync.json?.jobId) {
      fail(`standby sync-now: ${sync.status} ${sync.text}`);
    }
    const syncJob = await pollPanelJob(source, String(sync.json.jobId));
    if (syncJob.status !== "ok") {
      const detail = (syncJob as { errorDetail?: string }).errorDetail;
      fail(
        `standby sync-now job failed: ${detail ? `${detail} — ` : ""}${JSON.stringify(syncJob)}`,
      );
    }
    log("standby sync-now OK");

    await composeExec(
      docker,
      "source-panel",
      "systemctl is-active vpn-manager-mgmt-portal.service",
    ).then((r) => {
      if (r.exitCode !== 0 || !r.stdout.includes("active")) {
        fail(`source mgmt portal inactive: ${r.stderr || r.stdout}`);
      }
    });
    await composeExec(
      docker,
      "standby-target",
      "systemctl is-active vpn-manager-mgmt-bridge.service || (systemctl status vpn-manager-mgmt-bridge.service --no-pager; exit 1)",
    ).then((r) => {
      if (r.exitCode !== 0) {
        fail(`standby mgmt bridge inactive: ${r.stderr || r.stdout}`);
      }
    });
    await assertMgmtBridgeReadyForTunnel(docker, SOURCE.panelHost);
    tunnelLocalPort = await fetchMgmtTunnelLocalPort(source, standbyProfileId);
    await waitForBridgeRealityEstablished(docker, 90_000);
    await waitForMgmtTunnelBanner(
      docker,
      "source-panel",
      tunnelLocalPort,
      "before transfer (source portal)",
    );

    const standbyClient = targetPanelClient(STANDBY_TARGET);
    await waitForPanelLogin(standbyClient, "standby mirror target");
    await assertRole(standbyClient, "standby", "standby mirror target");
    await assertStandbyFence(standbyClient, "standby mirror target");

    await assertSubscriptionVhost(STANDBY_TARGET.localHttpsPort);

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
    requireTransferSteps(steps, "transfer execute");
    log("panel transfer execute OK");

    await waitForMgmtTunnelBanner(
      docker,
      "transfer-target",
      tunnelLocalPort,
      "after transfer (target portal)",
    );
    await assertBridgePanelHostOnNode(
      STANDBY_TARGET.sshPort,
      TRANSFER_TARGET.panelHost,
      "after transfer (node bridge)",
      { waitRepointStatus: true },
    );

    const statusAfterXfer = await source.getStatus();
    if (statusAfterXfer.json?.role !== "standby") {
      fail(`status should show standby after transfer, got ${JSON.stringify(statusAfterXfer.json)}`);
    }
    const epochAfterXfer = Number(statusAfterXfer.json?.epoch ?? 0);
    if (epochAfterXfer <= epoch0) {
      fail(
        `transfer should bump epoch (${epoch0} -> ${epochAfterXfer}), status=${JSON.stringify(statusAfterXfer.json)}`,
      );
    }

    const transferClient = targetPanelClient(TRANSFER_TARGET);
    await waitForPanelLogin(transferClient, "transfer target");
    await assertRole(transferClient, "primary", "transfer target after execute");
    await assertPrimaryPublicPanelUrlOnHost(
      docker,
      "transfer-target",
      expectedPrimaryPublicPanelUrl(TRANSFER_TARGET.panelHost, TRANSFER_TARGET.panelPort),
      "transfer target after execute",
    );
    const transferEpoch = Number((await transferClient.getRole()).json?.epoch ?? 0);
    if (transferEpoch !== epochAfterXfer) {
      fail(`transfer target epoch ${transferEpoch} should match source standby epoch ${epochAfterXfer}`);
    }
    for (let fenceCheck = 1; fenceCheck <= 2; fenceCheck++) {
      const transferMut = await transferClient.patchSettings({
        acmeEmail: `transfer-primary-fence-${fenceCheck}@example.test`,
      });
      if (transferMut.status !== 200) {
        fail(
          `transfer target mutating PATCH (fence check ${fenceCheck}) expected 200, got ${transferMut.status}`,
        );
      }
      await assertRole(transferClient, "primary", `transfer target after fence check ${fenceCheck}`);
    }
    const copyStepsOk = steps.some(
      (s) =>
        (s.step === "stage_code" || s.step === "copy_tls" || s.step === "provision_tls") &&
        (s.status === "ok" || s.status === "skipped"),
    );
    if (!copyStepsOk) {
      fail(
        `expected ssh copy transfer steps ok (production buildCopyFileToRemoteViaSsh), steps=${JSON.stringify(steps)}`,
      );
    }
    log("transfer target primary login + two fence checks + ssh copy steps OK");

    await assertNginxIncludeDirsClean(
      docker,
      "transfer-target",
      "transfer target after execute",
    );

    await assertRole(source, "standby", "source after transfer");
    await assertStandbyFence(source, "source after transfer");

    const promoteStart = await source.postPromote({});
    if (promoteStart.status !== 202 || !promoteStart.json?.jobId) {
      fail(`promote failed: ${promoteStart.status} ${promoteStart.text}`);
    }
    const promoteJob = await pollPanelJob(source, String(promoteStart.json.jobId));
    if (promoteJob.status !== "ok") {
      fail(`promote job failed: ${promoteJob.errorDetail ?? JSON.stringify(promoteJob)}`);
    }
    if (!Array.isArray(promoteJob.steps) || promoteJob.steps.length < 2) {
      fail(`promote job should record steps (got ${promoteJob.steps?.length ?? 0})`);
    }
    const promote = { json: promoteJob.result as Record<string, unknown> };
    const epochAfterPromote = Number(promote.json?.epoch ?? 0);
    if (epochAfterPromote <= epochAfterXfer) {
      fail(`promote should bump epoch (${epochAfterXfer} -> ${epochAfterPromote})`);
    }
    const promoteRepoint = (
      promote.json as {
        repoint?: { ok?: boolean; perTunnel?: Array<{ ok: boolean; detail: string; label?: string }> };
      }
    )?.repoint;
    const promoteRepointFailed = (promoteRepoint?.perTunnel ?? []).filter((t) => !t.ok);
    if (promoteRepointFailed.length > 0) {
      fail(`promote mgmt repoint failed: ${JSON.stringify(promoteRepointFailed)}`);
    }
    if (promoteRepoint?.ok === false) {
      fail(`promote repoint.ok=false: ${JSON.stringify(promoteRepoint)}`);
    }
    const repointWarnings = (promoteRepoint as { warnings?: string[] } | undefined)?.warnings ?? [];
    const nginxWarning = repointWarnings.find((w) =>
      w.includes("CDN management-tunnel nginx apply failed"),
    );
    if (nginxWarning) {
      fail(`promote repoint must not warn on cdn nginx: ${nginxWarning}`);
    }
    const promoteSteps = (promoteJob.steps ?? []) as Array<{ step: string; status: string }>;
    const cdnNginxStep = [...promoteSteps].reverse().find((s) => s.step === "cdn_nginx");
    if (!cdnNginxStep || (cdnNginxStep.status !== "ok" && cdnNginxStep.status !== "skipped")) {
      fail(`promote repoint must record cdn_nginx ok (got ${JSON.stringify(cdnNginxStep)})`);
    }
    await assertNginxIncludeDirsClean(docker, "source-panel", "source after promote");
    await assertRole(source, "primary", "after promote");
    await assertMgmtBridgeReadyForTunnel(docker, SOURCE.panelHost);
    await waitForBridgeRealityEstablished(docker, 90_000);
    // Reverse-SSH banner on the panel requires the bridge to finish repoint back to source.
    await waitForBridgeRepointOkOnNode(STANDBY_TARGET.sshPort, "after promote (node bridge)", 120_000);
    await waitForMgmtTunnelBanner(
      docker,
      "source-panel",
      tunnelLocalPort,
      "after promote (source portal)",
    );
    await assertBridgePanelHostOnNode(
      STANDBY_TARGET.sshPort,
      SOURCE.panelHost,
      "after promote (node bridge)",
    );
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

    const promote2Start = await source.postPromote({});
    if (promote2Start.status !== 202 || !promote2Start.json?.jobId) {
      fail(`second promote failed: ${promote2Start.status}`);
    }
    const promote2Job = await pollPanelJob(source, String(promote2Start.json.jobId));
    if (promote2Job.status !== "ok") {
      fail(`second promote job failed: ${promote2Job.errorDetail ?? JSON.stringify(promote2Job)}`);
    }
    const promote2 = { json: promote2Job.result as Record<string, unknown> };
    const epochAfterPromote2 = Number(promote2.json?.epoch ?? 0);
  if (epochAfterPromote2 <= epochAfterPromote) {
      fail(`second promote should bump epoch (${epochAfterPromote} -> ${epochAfterPromote2})`);
    }
    await assertRole(source, "primary", "after second promote");

    const cfg2 = await source.postStandbyConfigure({
      targetProfileId: transferProfileId,
      targetPanelHost: TRANSFER_TARGET.panelHost,
      targetPanelPort: TRANSFER_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      bootstrapMissingDeps: true,
      primaryPanelUrl: `https://${SOURCE.panelHost}/${E2E_WEB_BASE_SLUG}/`,
    });
    if (cfg2.status !== 202 || !cfg2.json?.jobId) {
      fail(`standby re-configure before switch: ${cfg2.status} ${cfg2.text}`);
    }
    const cfg2Job = await pollPanelJob(source, String(cfg2.json.jobId));
    if (cfg2Job.status !== "ok") {
      fail(`standby re-configure job failed: ${JSON.stringify(cfg2Job)}`);
    }

    const sw = await source.postSwitchPrimary({ targetProfileId: transferProfileId });
    if (sw.status !== 202 || !sw.json?.jobId) {
      fail(`switch-primary: ${sw.status} ${sw.text}`);
    }
    const swJob = await pollPanelJob(source, String(sw.json.jobId));
    if (swJob.status !== "ok") {
      fail(`switch-primary job failed: ${JSON.stringify(swJob)}`);
    }
    await assertRole(source, "standby", "after switch-primary");
    const fenced = await source.getStatus();
    if (fenced.json?.role !== "standby") {
      fail(`switch-primary should leave source standby, got ${JSON.stringify(fenced.json)}`);
    }
    const epochAfterSwitch = Number(fenced.json?.epoch ?? 0);
    if (epochAfterSwitch <= epochAfterPromote2) {
      fail(`switch-primary should advance epoch (${epochAfterPromote2} -> ${epochAfterSwitch})`);
    }
    await assertStandbyFence(source, "source after switch-primary");

    const transferPrimaryAfterSwitch = targetPanelClient(TRANSFER_TARGET);
    await waitForPanelLogin(transferPrimaryAfterSwitch, "transfer target after switch");
    await assertRole(transferPrimaryAfterSwitch, "primary", "transfer target after switch-primary");
    await waitForBridgeRepointOkOnNode(
      STANDBY_TARGET.sshPort,
      "after switch-primary (node bridge repoint)",
      120_000,
    );
    await assertBridgePanelHostOnNode(
      STANDBY_TARGET.sshPort,
      TRANSFER_TARGET.panelHost,
      "after switch-primary (node bridge dials transfer target)",
    );
    await waitForMgmtTunnelBanner(
      docker,
      "transfer-target",
      tunnelLocalPort,
      "after switch-primary (transfer target portal)",
    );

    const promoteAfterSwitchStart = await source.postPromote({});
    if (promoteAfterSwitchStart.status !== 202 || !promoteAfterSwitchStart.json?.jobId) {
      fail(`promote after switch: ${promoteAfterSwitchStart.status} ${promoteAfterSwitchStart.text}`);
    }
    const promoteAfterSwitchJob = await pollPanelJob(
      source,
      String(promoteAfterSwitchStart.json.jobId),
    );
    if (promoteAfterSwitchJob.status !== "ok") {
      fail(
        `promote after switch job failed: ${promoteAfterSwitchJob.errorDetail ?? JSON.stringify(promoteAfterSwitchJob)}`,
      );
    }
    await assertRole(source, "primary", "after promote following switch-primary");
    await waitForMgmtTunnelBanner(
      docker,
      "source-panel",
      tunnelLocalPort,
      "after promote following switch-primary",
    );
    await assertBridgePanelHostOnNode(
      STANDBY_TARGET.sshPort,
      SOURCE.panelHost,
      "after promote following switch-primary",
      { waitRepointStatus: true },
    );

    const transferMirrorCfg = await source.postStandbyConfigure({
      targetProfileId: transferProfileId,
      targetPanelHost: TRANSFER_TARGET.panelHost,
      targetPanelPort: TRANSFER_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      bootstrapMissingDeps: true,
      primaryPanelUrl: `https://${SOURCE.panelHost}/${E2E_WEB_BASE_SLUG}/`,
    });
    if (transferMirrorCfg.status !== 202 || !transferMirrorCfg.json?.jobId) {
      fail(`transfer mirror configure for self-promote: ${transferMirrorCfg.status} ${transferMirrorCfg.text}`);
    }
    const transferMirrorJob = await pollPanelJob(source, String(transferMirrorCfg.json.jobId));
    if (transferMirrorJob.status !== "ok") {
      fail(`transfer mirror configure failed: ${JSON.stringify(transferMirrorJob)}`);
    }
    const transferMirrorClient = targetPanelClient(TRANSFER_TARGET);
    await waitForPanelLogin(transferMirrorClient, "transfer target standby mirror");
    await assertRole(transferMirrorClient, "standby", "transfer target before self-promote");
    const selfPromoteStart = await transferMirrorClient.postPromote({});
    if (selfPromoteStart.status !== 202 || !selfPromoteStart.json?.jobId) {
      fail(`transfer target self-promote: ${selfPromoteStart.status} ${selfPromoteStart.text}`);
    }
    const selfPromoteJob = await pollPanelJob(
      transferMirrorClient,
      String(selfPromoteStart.json.jobId),
    );
    if (selfPromoteJob.status !== "ok") {
      fail(
        `transfer target self-promote failed: ${selfPromoteJob.errorDetail ?? JSON.stringify(selfPromoteJob)}`,
      );
    }
    await assertRole(transferMirrorClient, "primary", "transfer target after self-promote");
    await waitForBridgeRepointOkOnNode(
      STANDBY_TARGET.sshPort,
      "after transfer target self-promote (node bridge)",
      120_000,
    );
    await assertBridgePanelHostOnNode(
      STANDBY_TARGET.sshPort,
      TRANSFER_TARGET.panelHost,
      "after transfer target self-promote (bridge node)",
    );
    await waitForMgmtTunnelBanner(
      docker,
      "transfer-target",
      tunnelLocalPort,
      "after transfer target self-promote",
    );
    log("switch-primary bridge verification, promote-after-switch, and transfer-target self-promote OK");
  } catch (e) {
    await dumpFailureDiagnostics(docker).catch(() => undefined);
    throw e;
  } finally {
    await compose(docker, ["down", "-v"]).catch(() => undefined);
  }
  log(`run ${runIndex} passed`);
}

async function runCutoverFailureSuite(docker: string) {
  log("===== cutover failure (rollback) run =====");
  process.env.VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME = "1";
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

  await compose(docker, ["down", "--remove-orphans", "-v"]).catch(() => undefined);
  await compose(docker, ["build"]);
  await compose(docker, ["up", "-d", "--force-recreate", "--remove-orphans"]);
  await waitForSourcePanelBootstrap(docker);

  try {
    const force = await composeExec(
      docker,
      "source-panel",
      `set -euo pipefail
install -d -m 755 /etc/systemd/system/vpn-manager.service.d
cat > /etc/systemd/system/vpn-manager.service.d/cutover-fail.conf <<'EOF'
[Service]
Environment=VPN_MANAGER_PANEL_TRANSFER_FORCE_CUTOVER_FAIL=1
EOF
systemctl daemon-reload
systemctl restart vpn-manager.service
sleep 10
systemctl is-active vpn-manager.service
`,
      120_000,
    );
    if (force.exitCode !== 0) {
      fail(`force cutover fail env: ${force.stderr || force.stdout}`);
    }
    await waitForSourcePanelBootstrap(docker, 300_000);

    const source = createPanelApiClient({
      localHttpsPort: SOURCE.localHttpsPort,
      panelHost: SOURCE.panelHost,
      panelPort: SOURCE.panelPort,
    });
    await waitForPanelLogin(source, "source-cutover-fail");

    const transferProfile = await source.postProfile({
      label: "e2e-cutover-fail-target",
      host: TRANSFER_TARGET.dockerIp,
      sshPort: 22,
      sshUser: "root",
      sshPassword: E2E_SSH_PASSWORD,
    });
    if (transferProfile.status !== 201) {
      fail(`cutover-fail profile: ${transferProfile.text}`);
    }
    const transferProfileId = Number((transferProfile.json as { id?: number })?.id);

    const xfer = await source.postExecute({
      targetProfileId: transferProfileId,
      targetPanelHost: TRANSFER_TARGET.panelHost,
      targetPanelPort: TRANSFER_TARGET.panelPort,
      conflictStrategy: "backup_and_replace",
      retireSource: false,
      bootstrapMissingDeps: true,
      updateMgmtTunnels: false,
    });
    if (xfer.status !== 202 || !xfer.json?.jobId) {
      fail(`cutover-fail execute: ${xfer.status} ${xfer.text}`);
    }
    const job = await pollPanelJob(source, String(xfer.json.jobId));
    if (job.status === "ok") {
      fail("cutover-fail execute expected job failure");
    }
    const steps = (job.steps as { step: string; status: string }[] | undefined) ?? [];
    if (!steps.some((s) => s.step === "atomic_cutover" && s.status === "fail")) {
      fail(`expected atomic_cutover fail, steps=${JSON.stringify(steps)}`);
    }
    if (!steps.some((s) => s.step === "rollback_source" && s.status === "ok")) {
      fail(`expected rollback_source ok, steps=${JSON.stringify(steps)}`);
    }
    await assertRole(source, "primary", "after cutover failure");
    log("cutover failure rollback OK");
  } catch (e) {
    await dumpFailureDiagnostics(docker).catch(() => undefined);
    throw e;
  } finally {
    await compose(docker, ["down", "-v"]).catch(() => undefined);
  }
}

async function main() {
  const docker = requireDocker();
  const runs = Math.max(1, Number(process.env.PANEL_E2E_RUNS ?? "3"));
  await mkdir("/tmp", { recursive: true }).catch(() => undefined);

  const results: { run: number; ok: boolean; error?: string }[] = [];
  if (process.env.PANEL_E2E_SKIP_CUTOVER_FAIL !== "1") {
    try {
      await runCutoverFailureSuite(docker);
      results.push({ run: 0, ok: true });
      log("cutover failure suite: PASS");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ run: 0, ok: false, error: `cutover-fail: ${msg}` });
      console.error(`[panel-transfer-e2e] cutover failure suite: FAIL — ${msg}`);
    }
  }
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