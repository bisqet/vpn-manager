import { panelNginxVhostPath, renderPanelNginxVhost } from "./panelNginx";

export const BOOTSTRAP_APT_PACKAGES =
  "nginx sqlite3 git curl unzip openssl ca-certificates";

export function safeTlsFileHost(panelHost: string): string {
  return panelHost.replace(/[^a-zA-Z0-9.-]/g, "_");
}

export function missingToolIdsFromChecks(
  checks: { id: string; status: string }[],
): string[] {
  const toolIds = ["bun", "nginx", "sqlite3", "git"] as const;
  const missing: string[] = [];
  for (const id of toolIds) {
    const check = checks.find((c) => c.id === id);
    if (check && check.status !== "ok") {
      missing.push(id);
    }
  }
  return missing;
}

export function renderBootstrapDepsScript(missingTools: string[]): string {
  const needsApt = missingTools.some((t) => t !== "bun");
  const needsBun = missingTools.includes("bun");
  const parts: string[] = ["set -euo pipefail"];
  if (needsApt) {
    parts.push(
      `export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ${BOOTSTRAP_APT_PACKAGES}`,
    );
  }
  if (needsBun) {
    parts.push(`if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi
if [ -x /root/.bun/bin/bun ] && [ ! -e /usr/local/bin/bun ]; then
  ln -sf /root/.bun/bin/bun /usr/local/bin/bun
elif [ -x /root/.bun/bin/bun ]; then
  ln -sf /root/.bun/bin/bun /usr/local/bin/bun
fi`);
  } else {
    parts.push(`if [ -x /root/.bun/bin/bun ] && [ ! -e /usr/local/bin/bun ]; then
  ln -sf /root/.bun/bin/bun /usr/local/bin/bun
fi`);
  }
  parts.push('echo "BOOTSTRAP_DEPS_OK"');
  return parts.join("\n");
}

export function renderStageCodeScript(remoteBundle: string): string {
  const escapedBundle = remoteBundle.replace(/'/g, "'\\''");
  return `set -e
install -d -m 755 /opt/vpn-manager
cd /opt/vpn-manager
if [ -d .git ]; then
  git fetch '${escapedBundle}' HEAD
  git checkout -f FETCH_HEAD
else
  find /opt/vpn-manager -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  git clone '${escapedBundle}' .
  git checkout -f HEAD
fi
export PATH="/root/.bun/bin:/usr/local/bin:$PATH"
if bun install --frozen-lockfile 2>/dev/null; then echo BUN_INSTALL_MODE=frozen; else bun install; fi
rm -rf apps/web/dist
bun --cwd apps/web build
echo STAGE_CODE_OK`;
}

export function renderResolvePanelTlsScript(panelHost: string): string {
  const safe = safeTlsFileHost(panelHost);
  const leCert = `/etc/letsencrypt/live/${panelHost}/fullchain.pem`;
  const leKey = `/etc/letsencrypt/live/${panelHost}/privkey.pem`;
  const selfCert = `/etc/vpn-manager/tls/${safe}.crt`;
  const selfKey = `/etc/vpn-manager/tls/${safe}.key`;
  const hostEsc = panelHost.replace(/'/g, "'\\''");
  return `set -euo pipefail
LE_CERT='${leCert.replace(/'/g, "'\\''")}'
LE_KEY='${leKey.replace(/'/g, "'\\''")}'
if [ -f "$LE_CERT" ] && [ -f "$LE_KEY" ]; then
  echo SSL_CERT=$LE_CERT
  echo SSL_KEY=$LE_KEY
  echo SSL_SELF_SIGNED=0
else
  install -d -m 700 /etc/vpn-manager/tls
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 \\
    -subj "/CN=${hostEsc}" \\
    -addext "subjectAltName=DNS:${hostEsc}" \\
    -keyout '${selfKey.replace(/'/g, "'\\''")}' \\
    -out '${selfCert.replace(/'/g, "'\\''")}'
  chmod 600 '${selfKey.replace(/'/g, "'\\''")}'
  echo SSL_CERT=${selfCert}
  echo SSL_KEY=${selfKey}
  echo SSL_SELF_SIGNED=1
fi`;
}

export function renderPanelNginxWithTls(input: {
  panelHost: string;
  panelPort: number;
  appPort: number;
  webBasePathSlug: string;
  sslCertPath: string;
  sslKeyPath: string;
}): { vhostPath: string; vhost: string } {
  const vhostPath = panelNginxVhostPath(input.panelHost);
  const vhost = renderPanelNginxVhost({
    panelHost: input.panelHost,
    panelPort: input.panelPort,
    appPort: input.appPort,
    webBasePathSlug: input.webBasePathSlug,
    sslCertPath: input.sslCertPath,
    sslKeyPath: input.sslKeyPath,
  });
  return { vhostPath, vhost };
}