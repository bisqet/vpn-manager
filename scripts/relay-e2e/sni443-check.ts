#!/usr/bin/env bun
/**
 * SNI:443 stream front checks (docker e2e supplement).
 * Runs production renderSni443HostApplyScript output unmodified against a realistic nginx layout.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderStreamFrontConf } from "../../apps/server/src/relay/sni443/renderStreamFront";
import { renderSni443HostApplyScript } from "../../apps/server/src/relay/sni443/sni443Apply";
import {
  SNI443_DEFAULT_HTTPS_BACKEND_PORT,
  SNI443_HTTPS_PROXY_HOP_PORT,
} from "../../apps/server/src/relay/sni443/constants";
import { DEBIAN_STOCK_NGINX_DEFAULT_SITE } from "../../apps/server/src/relay/sni443/debianStockDefaultSite";

const ROOT = join(import.meta.dir, "../..");

const unit = spawnSync("bun", ["test", "apps/server/src/relay/sni443"], {
  cwd: ROOT,
  stdio: "inherit",
});
if (unit.status !== 0) process.exit(unit.status ?? 1);

const dockerfile = readFileSync(join(ROOT, "scripts/relay-e2e/Dockerfile.relay"), "utf8");
if (!dockerfile.includes("libnginx-mod-stream")) {
  console.error("Dockerfile.relay missing libnginx-mod-stream");
  process.exit(1);
}

const D = process.env.DOCKER;
const ENTRY = "relay-e2e-entry-1";

const ROUTE_SNI = "vision-route.sni443-e2e.test";
const ROUTE_UPSTREAM = "p99_vision";
/** Must not collide with relay pair-1 vision bind on 9443 in the entry container. */
const ROUTE_PORT = 49_592;
const SUBS_SNI = "subs.sni443-e2e.test";
const PANEL_SNI = "panel.sni443-e2e.test";
const SITE_SNI = "sni443-e2e.test";
const DEFAULT_SNI = "default.sni443-e2e.test";

const CONF_FILES = [
  "/etc/nginx/sites-enabled/default",
  "/etc/nginx/conf.d/vpn-manager-panel-e2e.conf",
  "/etc/nginx/conf.d/vpn-manager-subs.conf",
  "/etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf",
  "/etc/nginx/conf.d/vpn-manager-sni443-e2e-default.conf",
] as const;

const debianDefaultForShell = DEBIAN_STOCK_NGINX_DEFAULT_SITE.replace(/'/g, `'\\''`);

function dockerExec(script: string): { code: number | null; stdout: string; stderr: string } {
  const res = spawnSync(D!, ["exec", "-i", ENTRY, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function tallyNginxLifecycle(stderr: string, stdout: string): void {
  const text = `${stderr}\n${stdout}`;
  for (const line of text.split("\n")) {
    const m = /^sni443-nginx-lifecycle: reloads=(\d+) restarts=(\d+)/.exec(line);
    if (m) {
      lifecycleReloads += Number(m[1]);
      lifecycleRestarts += Number(m[2]);
    }
  }
}

let lifecycleReloads = 0;
let lifecycleRestarts = 0;

function dockerExecApply(script: string): ReturnType<typeof dockerExec> {
  const res = dockerExec(script);
  tallyNginxLifecycle(res.stderr, res.stdout);
  return res;
}

function shaSumScript(): string {
  return `sha256sum ${CONF_FILES.join(" ")}`;
}

if (D && process.env.SKIP_DOCKER_E2E !== "1") {
  const prep = dockerExec(`set -euo pipefail
command -v nginx >/dev/null
command -v openssl >/dev/null
command -v curl >/dev/null
command -v ss >/dev/null
mkdir -p /etc/nginx/sites-enabled /etc/nginx/conf.d /tmp/sni443-e2e-tls /var/log/nginx
printf '%s' '${debianDefaultForShell}' > /etc/nginx/sites-enabled/default
chmod 644 /etc/nginx/sites-enabled/default
for name in panel subs site default vision; do
  openssl req -x509 -nodes -newkey rsa:2048 \\
    -keyout "/tmp/sni443-e2e-tls/\${name}-key.pem" \\
    -out "/tmp/sni443-e2e-tls/\${name}-cert.pem" -days 1 \\
    -subj "/CN=e2e-\${name}" 2>/dev/null
done
openssl req -x509 -nodes -newkey rsa:2048 \\
  -keyout /tmp/sni443-e2e-tls/route-vision-key.pem \\
  -out /tmp/sni443-e2e-tls/route-vision-cert.pem -days 1 \\
  -subj '/CN=${ROUTE_SNI}' 2>/dev/null
cat > /etc/nginx/conf.d/vpn-manager-panel-e2e.conf <<'EOF'
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name ${PANEL_SNI};
  ssl_certificate /tmp/sni443-e2e-tls/panel-cert.pem;
  ssl_certificate_key /tmp/sni443-e2e-tls/panel-key.pem;
  location / { return 200 'panel-ok\\n'; add_header Content-Type text/plain; }
}
EOF
cat > /etc/nginx/conf.d/vpn-manager-subs.conf <<'EOF'
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name ${SUBS_SNI};
  ssl_certificate /tmp/sni443-e2e-tls/subs-cert.pem;
  ssl_certificate_key /tmp/sni443-e2e-tls/subs-key.pem;
  location / { return 200 'subs-ok\\n'; add_header Content-Type text/plain; }
}
EOF
cat > /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf <<'EOF'
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name ${SITE_SNI};
  ssl_certificate /tmp/sni443-e2e-tls/site-cert.pem;
  ssl_certificate_key /tmp/sni443-e2e-tls/site-key.pem;
  location / { return 200 'ok\\n'; add_header Content-Type text/plain; }
}
EOF
cat > /etc/nginx/conf.d/vpn-manager-sni443-e2e-default.conf <<'EOF'
server {
  listen 443 ssl default_server;
  listen [::]:443 ssl default_server;
  server_name ${DEFAULT_SNI} _;
  ssl_certificate /tmp/sni443-e2e-tls/default-cert.pem;
  ssl_certificate_key /tmp/sni443-e2e-tls/default-key.pem;
  location / { return 200 'default-ok\\n'; add_header Content-Type text/plain; }
}
EOF
# TLS-only vision backend (no HTTP) — route verify must use stream log + TLS, not curl.
if [ -f /tmp/sni443-e2e-vision-s_server.pid ]; then
  kill "$(cat /tmp/sni443-e2e-vision-s_server.pid)" 2>/dev/null || true
fi
( while true; do
    openssl s_server -accept 127.0.0.1:${ROUTE_PORT} \\
      -cert /tmp/sni443-e2e-tls/route-vision-cert.pem \\
      -key /tmp/sni443-e2e-tls/route-vision-key.pem -quiet -naccept 1 </dev/null >/dev/null 2>&1 || true
  done ) >/tmp/sni443-e2e-vision-s_server.log 2>&1 &
echo $! > /tmp/sni443-e2e-vision-s_server.pid
_sni443_s_server_ok=0
for _try in 1 2 3 4 5 6 7 8 9 10; do
  if ss -ltn | grep -qE ':${ROUTE_PORT}[[:space:]]'; then
    _sni443_s_server_ok=1
    break
  fi
  sleep 0.2
done
if [ "$_sni443_s_server_ok" != "1" ]; then
  echo 'vision s_server not listening' >&2
  cat /tmp/sni443-e2e-vision-s_server.log >&2 || true
  exit 1
fi
nginx -t
if pgrep -x nginx >/dev/null 2>&1; then
  nginx -s reload
else
  nginx
fi
${shaSumScript()} > /tmp/sni443-pre-enable.sha
`);
  if (prep.code !== 0) {
    console.error("sni443-check: prep failed", prep.stderr || prep.stdout);
    process.exit(1);
  }

  const streamConf = renderStreamFrontConf({
    websiteSnis: [SITE_SNI, SUBS_SNI, PANEL_SNI, DEFAULT_SNI],
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    routes: [
      {
        pairId: 99,
        purpose: "vision",
        sni: ROUTE_SNI,
        entryPort: ROUTE_PORT,
        upstreamName: ROUTE_UPSTREAM,
      },
    ],
  });

  const stamp = `e2e-${Date.now()}`;
  const websiteVerify = [SITE_SNI, SUBS_SNI, PANEL_SNI];
  const routesForVerify = [{ sni: ROUTE_SNI, upstreamName: ROUTE_UPSTREAM }];

  const enableScript = renderSni443HostApplyScript({
    streamConf,
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    disableFront: false,
    websiteSnisForVerify: websiteVerify,
    routesForVerify,
    localBackendPortsForVerify: [SNI443_HTTPS_PROXY_HOP_PORT],
    stamp,
  });

  const enable = dockerExecApply(enableScript);
  if (enable.code !== 0) {
    console.error("sni443-check: enable failed");
    console.error(enable.stderr || enable.stdout || "(no output)");
    const diag = dockerExec(`tail -n 30 /var/log/nginx/vpn-manager-sni443.log 2>/dev/null || true
nginx -t 2>&1 || true
ls -la /etc/nginx/vpn-manager-sni443 2>/dev/null || true
`);
    console.error(diag.stdout || diag.stderr);
    process.exit(1);
  }

  const postEnable = dockerExec(`set -euo pipefail
grep -q 'vpn-manager-subs.conf' /etc/nginx/vpn-manager-sni443/https-move.manifest
grep -q 'vpn-manager-panel-e2e.conf' /etc/nginx/vpn-manager-sni443/https-move.manifest
test -f /etc/nginx/vpn-manager-sni443/stream.conf
test -f /etc/logrotate.d/vpn-manager-sni443
for sni in ${SUBS_SNI} ${SITE_SNI} ${PANEL_SNI}; do
  code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve "$sni:443:127.0.0.1" "https://$sni/" || echo "000")
  test "$code" = "200" || { echo "unexpected status $code for $sni" >&2; exit 1; }
done
grep -q '${ROUTE_SNI}' /etc/nginx/vpn-manager-sni443/stream.conf
_log_off=$(wc -c < /var/log/nginx/vpn-manager-sni443.log 2>/dev/null | tr -d ' ' || echo 0)
_sni443_tls_out=$(timeout 5 openssl s_client -servername '${ROUTE_SNI}' -connect 127.0.0.1:443 </dev/null 2>&1) || true
echo "$_sni443_tls_out" | grep -qE 'CONNECTED|Cipher is|SSL-Session'
sleep 2
tail -c +$((_log_off + 1)) /var/log/nginx/vpn-manager-sni443.log 2>/dev/null | grep -q "sni=${ROUTE_SNI}.*backend=${ROUTE_UPSTREAM}"
`);
  if (postEnable.code !== 0) {
    console.error("sni443-check: post-enable layout check failed", postEnable.stderr || postEnable.stdout);
    process.exit(1);
  }

  const disableCleanScript = renderSni443HostApplyScript({
    streamConf: "",
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    disableFront: true,
    websiteSnisForVerify: [],
    routesForVerify: [],
    stamp: `${stamp}-off-clean`,
  });
  const disableClean = dockerExecApply(disableCleanScript);
  if (disableClean.code !== 0) {
    console.error("sni443-check: byte-identical disable failed", disableClean.stderr || disableClean.stdout);
    process.exit(1);
  }

  const restored = dockerExec(`set -euo pipefail
diff -q /tmp/sni443-pre-enable.sha <(${shaSumScript()})
! test -d /etc/nginx/vpn-manager-sni443
! grep -q 'vpn-manager-sni443/stream.conf' /etc/nginx/nginx.conf 2>/dev/null
`);
  if (restored.code !== 0) {
    console.error("sni443-check: byte-identical disable restore failed", restored.stderr || restored.stdout);
    process.exit(1);
  }

  const enableAfterDisable = dockerExecApply(enableScript);
  if (enableAfterDisable.code !== 0) {
    console.error("sni443-check: re-enable after clean disable failed", enableAfterDisable.stderr || enableAfterDisable.stdout);
    process.exit(1);
  }

  const failStamp = `${stamp}-fail`;
  const failScript = renderSni443HostApplyScript({
    streamConf,
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    disableFront: false,
    websiteSnisForVerify: [],
    routesForVerify: [
      { sni: "stream-log-negative.verify.test", upstreamName: ROUTE_UPSTREAM },
    ],
    stamp: failStamp,
  });
  const fail = dockerExecApply(failScript);
  if (fail.code === 0) {
    console.error("sni443-check: expected verify failure + rollback");
    process.exit(1);
  }

  const rollbackOk = dockerExec(`set -euo pipefail
nginx -t
test -f /etc/nginx/vpn-manager-sni443/stream.conf
test -f /etc/nginx/vpn-manager-sni443/https-move.manifest
grep -q '${ROUTE_SNI}' /etc/nginx/vpn-manager-sni443/stream.conf
`);
  if (rollbackOk.code !== 0) {
    console.error("sni443-check: rollback after failed verify incomplete", rollbackOk.stderr || rollbackOk.stdout);
    process.exit(1);
  }

  const reEnableForEdit = dockerExecApply(enableScript);
  if (reEnableForEdit.code !== 0) {
    console.error("sni443-check: re-enable before edit test failed", reEnableForEdit.stderr || reEnableForEdit.stdout);
    process.exit(1);
  }

  const editWhileOn = dockerExec(`set -euo pipefail
echo '# sni443-e2e operator-edit' >> /etc/nginx/conf.d/vpn-manager-subs.conf
nginx -t && (systemctl reload nginx 2>/dev/null || nginx -s reload)
`);
  if (editWhileOn.code !== 0) {
    console.error("sni443-check: edit while enabled failed", editWhileOn.stderr || editWhileOn.stdout);
    process.exit(1);
  }

  const disableAfterEditScript = renderSni443HostApplyScript({
    streamConf: "",
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    disableFront: true,
    websiteSnisForVerify: [],
    routesForVerify: [],
    stamp: `${stamp}-off-edit`,
  });
  const disableAfterEdit = dockerExecApply(disableAfterEditScript);
  if (disableAfterEdit.code !== 0) {
    console.error("sni443-check: disable after edit failed", disableAfterEdit.stderr || disableAfterEdit.stdout);
    process.exit(1);
  }

  const editSurvived = dockerExec(`set -euo pipefail
grep -q 'sni443-e2e operator-edit' /etc/nginx/conf.d/vpn-manager-subs.conf
grep -qE 'listen[[:space:]]+443[[:space:]]+ssl' /etc/nginx/conf.d/vpn-manager-subs.conf
grep -qE 'listen[[:space:]]+\\[::\\]:443[[:space:]]+ssl' /etc/nginx/conf.d/vpn-manager-subs.conf
! test -d /etc/nginx/vpn-manager-sni443
`);
  if (editSurvived.code !== 0) {
    console.error("sni443-check: edit did not survive disable", editSurvived.stderr || editSurvived.stdout);
    process.exit(1);
  }

  dockerExec(`nginx -t 2>/dev/null && (systemctl reload nginx 2>/dev/null || nginx -s reload) || true`);
}

console.log(
  `sni443-check OK (nginx lifecycle in apply scripts: ${lifecycleReloads} reload(s), ${lifecycleRestarts} restart(s))`,
);