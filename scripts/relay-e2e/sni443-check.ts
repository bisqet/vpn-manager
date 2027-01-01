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
import {
  SNI443_DEFAULT_HTTPS_BACKEND_PORT,
  SNI443_HTTPS_PROXY_HOP_PORT,
} from "../../apps/server/src/relay/sni443/constants";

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
const SUBS_SNI = "subs.sni443-e2e.test";
const SITE_SNI = "sni443-e2e.test";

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
command -v ss >/dev/null
systemctl start nginx 2>/dev/null || nginx 2>/dev/null || true
rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true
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
  -keyout /tmp/sni443-e2e-tls/subs-key.pem -out /tmp/sni443-e2e-tls/subs-cert.pem -days 1 \\
  -subj '/CN=${SUBS_SNI}' 2>/dev/null
openssl req -x509 -nodes -newkey rsa:2048 \\
  -keyout /tmp/sni443-e2e-tls/site-key.pem -out /tmp/sni443-e2e-tls/site-cert.pem -days 1 \\
  -subj '/CN=${SITE_SNI}' 2>/dev/null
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
nginx -t
if pgrep -x nginx >/dev/null 2>&1; then
  systemctl reload nginx 2>/dev/null || nginx -s reload
else
  nginx
fi
mkdir -p /var/log/nginx && touch /var/log/nginx/vpn-manager-sni443.log 2>/dev/null || true
sha256sum /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf > /tmp/sni443-pre-enable.sha
openssl s_client -connect 127.0.0.1:443 -servername ${SUBS_SNI} </dev/null 2>/dev/null | openssl x509 -noout -subject > /tmp/sni443-pre-cert-subs.txt || true
openssl s_client -connect 127.0.0.1:443 -servername ${SITE_SNI} </dev/null 2>/dev/null | openssl x509 -noout -subject > /tmp/sni443-pre-cert-site.txt || true
`);
  if (prep.code !== 0) {
    console.error("sni443-check: prep failed", prep.stderr || prep.stdout);
    process.exit(1);
  }

  const streamConf = renderStreamFrontConf({
    websiteSnis: [SITE_SNI, SUBS_SNI],
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    routes: [
      {
        pairId: 99,
        purpose: "vision",
        sni: ROUTE_SNIS[0],
        entryPort: 9443,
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
    websiteSnisForVerify: [SITE_SNI, SUBS_SNI],
    allocatedSnisForVerify: [],
    localBackendPortsForVerify: [SNI443_HTTPS_PROXY_HOP_PORT],
    stamp,
  });

  const enable = dockerExec(enableScript);
  if (enable.code !== 0) {
    console.error("sni443-check: enable failed");
    console.error(enable.stderr || enable.stdout || "(no output)");
    const diag = dockerExec(`tail -n 20 /var/log/nginx/vpn-manager-sni443.log 2>/dev/null || true
wc -c /var/log/nginx/vpn-manager-sni443.log 2>/dev/null || true
nginx -t 2>&1 || true
grep -n vpn-manager-sni443 /etc/nginx/nginx.conf 2>/dev/null || true
ss -ltnp 2>/dev/null | grep 443 || true
`);
    console.error(diag.stdout || diag.stderr);
    process.exit(1);
  }

  const verify = dockerExec(`set -euo pipefail
nginx -T 2>/dev/null | grep -q 'map \\$ssl_preread_server_name' || { echo "missing stream map" >&2; exit 1; }
ss -ltnp 2>/dev/null | grep -E ':443[[:space:]]' | grep -qi nginx || { echo "port 443 not nginx" >&2; exit 1; }
grep -q 'vpn-manager-subs.conf' /etc/nginx/vpn-manager-sni443/https-move.manifest 2>/dev/null || { echo "subs vhost not migrated" >&2; exit 1; }
code_subs=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${SUBS_SNI}:443:127.0.0.1 "https://${SUBS_SNI}/" || echo "000")
test "$code_subs" = "200" || { echo "subs curl status $code_subs" >&2; exit 1; }
code_site=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${SITE_SNI}:443:127.0.0.1 "https://${SITE_SNI}/" || echo "000")
test "$code_site" = "200" || { echo "site curl status $code_site" >&2; exit 1; }
for sni in ${ROUTE_SNIS.join(" ")}; do
  grep -q "$sni" /etc/nginx/vpn-manager-sni443/stream.conf || { echo "route $sni missing from stream.conf" >&2; exit 1; }
  curl -k -o /dev/null -s --max-time 8 --resolve "$sni:443:127.0.0.1" "https://$sni/" 2>/dev/null || true
  openssl s_client -connect 127.0.0.1:443 -servername "$sni" </dev/null 2>/dev/null || true
  found=0
  for _try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if tail -n 200 /var/log/nginx/vpn-manager-sni443.log 2>/dev/null | grep -Fq "$sni"; then
      found=1
      break
    fi
    if tail -n 200 /var/log/nginx/vpn-manager-sni443.log 2>/dev/null | grep -Fq "backend=p99_vision"; then
      found=1
      break
    fi
    sleep 0.3
  done
  test "$found" = "1" || { echo "stream log missing $sni" >&2; exit 1; }
done
`);
  if (verify.code !== 0) {
    console.error("sni443-check: post-enable verify failed", verify.stderr || verify.stdout);
    const logDiag = dockerExec(`tail -n 30 /var/log/nginx/vpn-manager-sni443.log 2>&1 || true`);
    console.error(logDiag.stdout || logDiag.stderr);
    process.exit(1);
  }

  const postEnableSha = dockerExec(
    `sha256sum /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf > /tmp/sni443-post-enable.sha`,
  );
  if (postEnableSha.code !== 0) process.exit(1);

  const failStamp = `${stamp}-fail`;
  const failScript = renderSni443HostApplyScript({
    streamConf,
    httpsBackendPort: SNI443_DEFAULT_HTTPS_BACKEND_PORT,
    firstEnable: false,
    disableFront: false,
    websiteSnisForVerify: [],
    allocatedSnisForVerify: ["stream-log-negative.verify.test"],
    stamp: failStamp,
  });
  const fail = dockerExec(failScript);
  if (fail.code === 0) {
    console.error("sni443-check: expected verify failure + rollback");
    process.exit(1);
  }
  const rollbackOk = dockerExec(`set -euo pipefail
diff -q /tmp/sni443-post-enable.sha <(sha256sum /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf)
test -f /etc/nginx/vpn-manager-sni443/stream.conf
ss -ltnp 2>/dev/null | grep -E ':443[[:space:]]' | grep -qi nginx
`);
  if (rollbackOk.code !== 0) {
    console.error("sni443-check: rollback after failed verify incomplete", rollbackOk.stderr || rollbackOk.stdout);
    process.exit(1);
  }

  const reEnable = dockerExec(enableScript);
  if (reEnable.code !== 0) {
    console.error("sni443-check: re-enable after rollback failed", reEnable.stderr || reEnable.stdout);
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
diff -q /tmp/sni443-pre-enable.sha <(sha256sum /etc/nginx/conf.d/vpn-manager-subs.conf /etc/nginx/conf.d/vpn-manager-sni443-e2e-site.conf)
! test -f /etc/nginx/vpn-manager-sni443/stream.conf
! grep -q 'vpn-manager-sni443/stream.conf' /etc/nginx/nginx.conf 2>/dev/null
openssl s_client -connect 127.0.0.1:443 -servername ${SUBS_SNI} </dev/null 2>/dev/null | openssl x509 -noout -subject | diff -q /tmp/sni443-pre-cert-subs.txt - || exit 1
openssl s_client -connect 127.0.0.1:443 -servername ${SITE_SNI} </dev/null 2>/dev/null | openssl x509 -noout -subject | diff -q /tmp/sni443-pre-cert-site.txt - || exit 1
`);
  if (restored.code !== 0) {
    console.error("sni443-check: disable restore failed", restored.stderr || restored.stdout);
    process.exit(1);
  }

  dockerExec(`nginx -t 2>/dev/null && (systemctl reload nginx 2>/dev/null || nginx -s reload) || true`);
}

console.log("sni443-check OK");