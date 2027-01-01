#!/usr/bin/env bun
/**
 * SNI:443 stream front checks (docker e2e supplement).
 * Runs before api-harness so the entry host is not already front-migrated.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderStreamFrontConf } from "../../apps/server/src/relay/sni443/renderStreamFront";
import { renderSni443HostApplyScript } from "../../apps/server/src/relay/sni443/sni443Apply";
import { SNI443_DEFAULT_HTTPS_BACKEND_PORT } from "../../apps/server/src/relay/sni443/constants";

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

const ROUTE_SNIS = ["www.samsung.com"] as const;

function dockerExec(script: string): { code: number | null; stdout: string; stderr: string } {
  const res = spawnSync(D!, ["exec", "-i", ENTRY, "bash", "-s"], {
    input: script,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

if (D && process.env.SKIP_DOCKER_E2E !== "1") {
  const prep = dockerExec(`set -euo pipefail
command -v nginx >/dev/null
command -v openssl >/dev/null
systemctl start nginx 2>/dev/null || nginx 2>/dev/null || true
rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true
for subs in /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-subs.conf; do
  [ -f "$subs" ] && mv "$subs" "$subs.e2e-off"
done
ENTRY_IP=172.30.0.10
mkdir -p "/etc/letsencrypt/live/\${ENTRY_IP}"
if [ ! -f "/etc/letsencrypt/live/\${ENTRY_IP}/fullchain.pem" ]; then
  openssl req -x509 -nodes -newkey rsa:2048 \\
    -keyout "/etc/letsencrypt/live/\${ENTRY_IP}/privkey.pem" \\
    -out "/etc/letsencrypt/live/\${ENTRY_IP}/fullchain.pem" \\
    -days 1 -subj "/CN=\${ENTRY_IP}" 2>/dev/null
fi
mkdir -p /etc/nginx/conf.d /tmp/sni443-e2e-tls
openssl req -x509 -nodes -newkey rsa:2048 \\
  -keyout /tmp/sni443-e2e-tls/key.pem -out /tmp/sni443-e2e-tls/cert.pem -days 1 \\
  -subj '/CN=sni443-e2e.test' 2>/dev/null
cat > /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf <<'EOF'
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name sni443-e2e.test;
  ssl_certificate /tmp/sni443-e2e-tls/cert.pem;
  ssl_certificate_key /tmp/sni443-e2e-tls/key.pem;
  location / { return 200 'ok\\n'; add_header Content-Type text/plain; }
}
EOF
nginx -t
if pgrep -x nginx >/dev/null 2>&1; then
  systemctl reload nginx 2>/dev/null || nginx -s reload
else
  nginx
fi
nohup bash -c 'while true; do nc -l 127.0.0.1 39592 </dev/null; done' >/dev/null 2>&1 &
sleep 0.2
`);
  if (prep.code !== 0) {
    console.error("sni443-check: prep failed", prep.stderr || prep.stdout);
    process.exit(1);
  }

  const streamConf = renderStreamFrontConf({
    websiteSnis: ["sni443-e2e.test"],
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    routes: [
      {
        pairId: 99,
        purpose: "vision",
        sni: ROUTE_SNIS[0],
        entryPort: 39592,
        upstreamName: "p99_vision",
      },
    ],
  });

  const stamp = `e2e-${Date.now()}`;
  const enableScript = renderSni443HostApplyScript({
    streamConf,
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    firstEnable: true,
    disableFront: false,
    websiteSnisForVerify: [],
    allocatedSnisForVerify: [],
    stamp,
  });

  const enable = dockerExec(enableScript);
  if (enable.code !== 0) {
    console.error("sni443-check: enable failed");
    console.error(enable.stderr || enable.stdout || "(no output)");
    const diag = dockerExec(`nginx -t 2>&1 || true
grep -n vpn-manager-sni443 /etc/nginx/nginx.conf 2>/dev/null || true
ls -la /etc/nginx/vpn-manager-sni443 2>/dev/null || true
`);
    console.error(diag.stdout || diag.stderr);
    process.exit(1);
  }

  const verify = dockerExec(`set -euo pipefail
nginx -T 2>/dev/null | grep -q 'map \\$ssl_preread_server_name' || { echo "missing stream map" >&2; exit 1; }
code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve sni443-e2e.test:443:127.0.0.1 https://sni443-e2e.test/ || echo "000")
test "$code" = "200" || { echo "website curl status $code" >&2; exit 1; }
grep -q 'listen 127.0.0.1:${SNI443_DEFAULT_HTTPS_BACKEND_PORT}' /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf || { echo "backend listen missing" >&2; exit 1; }
for sni in ${ROUTE_SNIS.join(" ")}; do
  grep -q "$sni" /etc/nginx/vpn-manager-sni443/stream.conf || { echo "route $sni missing from stream.conf" >&2; exit 1; }
  out=$(timeout 4 openssl s_client -connect 127.0.0.1:443 -servername "$sni" </dev/null 2>&1 || true)
  if [ -z "$out" ]; then echo "route sni $sni: no openssl output" >&2; exit 1; fi
  echo "$out" | grep -qE 'CONNECTED|read:|write:|Cipher|error:' || { echo "route sni $sni failed" >&2; exit 1; }
done
`);
  if (verify.code !== 0) {
    console.error("sni443-check: post-enable verify failed", verify.stderr || verify.stdout);
    process.exit(1);
  }

  const cycle = dockerExec(`set -euo pipefail
systemctl stop nginx 2>/dev/null || nginx -s quit 2>/dev/null || true
sleep 1
systemctl start nginx 2>/dev/null || nginx
sleep 1
nginx -t
`);
  if (cycle.code !== 0) {
    console.error("sni443-check: nginx stop/start failed", cycle.stderr || cycle.stdout);
    process.exit(1);
  }

  const disableScript = renderSni443HostApplyScript({
    streamConf: "",
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    firstEnable: false,
    disableFront: true,
    websiteSnisForVerify: [],
    allocatedSnisForVerify: [],
    stamp: `${stamp}-off`,
  });
  const disable = dockerExec(disableScript);
  if (disable.code !== 0) {
    console.error("sni443-check: disable failed", disable.stderr || disable.stdout);
    process.exit(1);
  }

  const restored = dockerExec(`set -euo pipefail
grep -q 'listen 443 ssl' /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf
grep -q 'listen \\[::\\]:443 ssl' /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf
! grep -q '127.0.0.1:${SNI443_DEFAULT_HTTPS_BACKEND_PORT}' /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf || exit 1
`);
  if (restored.code !== 0) {
    console.error("sni443-check: listen restore failed", restored.stderr || restored.stdout);
    process.exit(1);
  }

  dockerExec(`for subs in /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-subs.conf; do
  [ -f "$subs.e2e-off" ] && mv "$subs.e2e-off" "$subs"
done
nginx -t 2>/dev/null && (systemctl reload nginx 2>/dev/null || nginx -s reload) || true
`);
}

console.log("sni443-check OK");