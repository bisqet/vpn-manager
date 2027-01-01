import type { NginxListenSslStyle } from "../nginx/vpnManagerNginx";
import {
  PANEL_NGINX_VHOST_PATH,
  renderPanelNginxVhost,
} from "./panelNginx";

export const BOOTSTRAP_APT_PACKAGES =
  "nginx sqlite3 git curl unzip openssl ca-certificates certbot python3-certbot-nginx";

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

/**
 * Top-level entries under the panel code root preserved across staging wipes.
 * `test-*` matches relay sidecar runtime dirs (rathole, hy2, etc.).
 */
export const RELAY_RUNTIME_OPT_PRESERVED = ["sidecars", "geo", "test-*"] as const;

/** Fixed preserved names (excludes the `test-*` glob token). */
export const RELAY_RUNTIME_OPT_SUBDIRS = RELAY_RUNTIME_OPT_PRESERVED.filter(
  (entry): entry is "sidecars" | "geo" => entry !== "test-*",
);

/**
 * Move existing relay runtime dirs aside before wiping the code root; registers an EXIT trap
 * to restore them if a later step fails before {@link renderRelayRuntimeDirsRestoreAfterStageShell}.
 */
export function renderRelayRuntimeDirsPreserveBeforeWipeShell(): string {
  const fixedNames = RELAY_RUNTIME_OPT_SUBDIRS;
  const stashFixed = fixedNames.map((name) => `relay_runtime_stash ${name}`).join("\n");
  const restoreFixed = fixedNames.map((name) => `relay_runtime_restore_entry ${name}`).join("\n  ");
  return `VM_ROOT="\${VPN_MANAGER_OPT_ROOT:-/opt/vpn-manager}"
VM_PARENT=$(dirname "$VM_ROOT")
RELAY_RUNTIME_PRESERVE_DIR=$(mktemp -d "$VM_PARENT/.vpn-manager-preserve.XXXXXX")
relay_runtime_stash() {
  local name="$1"
  if [ -e "$VM_ROOT/$name" ]; then
    mv -T "$VM_ROOT/$name" "$RELAY_RUNTIME_PRESERVE_DIR/$name"
  fi
}
relay_runtime_stash_test_glob() {
  local target base
  shopt -s nullglob
  for target in "$VM_ROOT"/test-*; do
    base=$(basename "$target")
    mv -T "$target" "$RELAY_RUNTIME_PRESERVE_DIR/$base"
  done
  shopt -u nullglob
}
relay_runtime_restore_entry() {
  local name="$1"
  if [ ! -e "$RELAY_RUNTIME_PRESERVE_DIR/$name" ]; then
    return 0
  fi
  if [ -e "$VM_ROOT/$name" ]; then
    local epoch
    epoch=$(date +%s)
    echo "relay_runtime_preserve: archive recreated \${name}; moving aside to \${name}.from-archive.\${epoch}" >&2
    mv -T "$VM_ROOT/$name" "$VM_ROOT/\${name}.from-archive.\${epoch}"
  fi
  mv -T "$RELAY_RUNTIME_PRESERVE_DIR/$name" "$VM_ROOT/$name"
}
relay_runtime_restore_all() {
  if [ "\${RELAY_RUNTIME_RESTORE_DONE:-0}" = "1" ]; then
    return 0
  fi
  RELAY_RUNTIME_RESTORE_DONE=1
  ${restoreFixed}
  local target base
  shopt -s nullglob
  for target in "$RELAY_RUNTIME_PRESERVE_DIR"/test-*; do
    base=$(basename "$target")
    relay_runtime_restore_entry "$base"
  done
  shopt -u nullglob
  rm -rf "$RELAY_RUNTIME_PRESERVE_DIR" 2>/dev/null || true
}
trap relay_runtime_restore_all EXIT
${stashFixed}
relay_runtime_stash_test_glob
`;
}

/** Restore relay runtime dirs after new code is unpacked; clears the failure EXIT trap. */
export function renderRelayRuntimeDirsRestoreAfterStageShell(): string {
  return `relay_runtime_restore_all
trap - EXIT
`;
}

export function renderBootstrapDepsScript(missingTools: string[]): string {
  const needsApt = missingTools.some((t) => t !== "bun");
  const needsBun = missingTools.includes("bun");
  const parts: string[] = ["set -euo pipefail"];
  if (needsApt) {
    parts.push(
      `export DEBIAN_FRONTEND=noninteractive
apt-get update -y < /dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y ${BOOTSTRAP_APT_PACKAGES} < /dev/null`,
    );
  }
  if (needsBun) {
    parts.push(`if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install < /dev/null | bash
fi
BUN_SRC=$(command -v bun 2>/dev/null || true)
if [ -z "$BUN_SRC" ] && [ -x /root/.bun/bin/bun ]; then BUN_SRC=/root/.bun/bin/bun; fi
if [ -n "$BUN_SRC" ] && [ ! -e /usr/local/bin/bun ]; then
  ln -sf "$BUN_SRC" /usr/local/bin/bun
fi`);
  } else {
    parts.push(`BUN_SRC=$(command -v bun 2>/dev/null || true)
if [ -z "$BUN_SRC" ] && [ -x /root/.bun/bin/bun ]; then BUN_SRC=/root/.bun/bin/bun; fi
if [ -n "$BUN_SRC" ] && [ ! -e /usr/local/bin/bun ]; then
  ln -sf "$BUN_SRC" /usr/local/bin/bun
fi`);
  }
  parts.push('echo "BOOTSTRAP_DEPS_OK"');
  return parts.join("\n");
}

export function renderStageCodeScript(remoteBundle: string): string {
  const escapedBundle = remoteBundle.replace(/'/g, "'\\''");
  return `set -e
if [ ! -d /opt/vpn-manager ]; then install -d -m 755 /opt/vpn-manager; else mkdir -p /opt/vpn-manager; fi
cd /opt/vpn-manager
if [ -d .git ]; then
  git fetch '${escapedBundle}' HEAD < /dev/null
  git checkout -f FETCH_HEAD
elif git clone '${escapedBundle}' . 2>/dev/null < /dev/null; then
  git checkout -f HEAD
else
${renderRelayRuntimeDirsPreserveBeforeWipeShell()}
  find /opt/vpn-manager -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  git clone '${escapedBundle}' . < /dev/null
  git checkout -f HEAD
${renderRelayRuntimeDirsRestoreAfterStageShell()}
fi
export PATH="/root/.bun/bin:/usr/local/bin:$PATH"
if bun install --frozen-lockfile < /dev/null 2>/dev/null; then echo BUN_INSTALL_MODE=frozen; else bun install < /dev/null; fi
rm -rf apps/web/dist
bun --cwd apps/web build < /dev/null
echo STAGE_CODE_OK`;
}

/** Read staged commit on a panel host: git HEAD when present, else marker (matches local resolve order). */
export function renderReadRemoteStagedCommitScript(): string {
  return `set -euo pipefail
if [ -d /opt/vpn-manager/.git ]; then
  git -C /opt/vpn-manager rev-parse HEAD
  exit 0
fi
if [ -f /opt/vpn-manager/.vpn-manager-staged-commit ]; then
  tr -d ' \\n\\r\\t' < /opt/vpn-manager/.vpn-manager-staged-commit
  exit 0
fi
exit 1
`;
}

export function renderStageCodeFromArchiveScript(remoteArchive: string, commitSha: string): string {
  const escapedArchive = remoteArchive.replace(/'/g, "'\\''");
  const escapedSha = commitSha.replace(/'/g, "'\\''");
  return `set -euo pipefail
VM_ROOT="\${VPN_MANAGER_OPT_ROOT:-/opt/vpn-manager}"
mkdir -p "$VM_ROOT"
${renderRelayRuntimeDirsPreserveBeforeWipeShell()}
find "$VM_ROOT" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
tar -xzf '${escapedArchive}' -C "$VM_ROOT"
${renderRelayRuntimeDirsRestoreAfterStageShell()}
echo '${escapedSha}' > "$VM_ROOT/.vpn-manager-staged-commit"
export PATH="/root/.bun/bin:/usr/local/bin:$PATH"
BUN_SRC=$(command -v bun 2>/dev/null || true)
if [ -z "$BUN_SRC" ] && [ -x /root/.bun/bin/bun ]; then BUN_SRC=/root/.bun/bin/bun; fi
if [ -n "$BUN_SRC" ] && [ ! -e /usr/local/bin/bun ]; then ln -sf "$BUN_SRC" /usr/local/bin/bun; fi
cd "$VM_ROOT"
if bun install --frozen-lockfile < /dev/null 2>/dev/null; then echo BUN_INSTALL_MODE=frozen; else bun install < /dev/null; fi
rm -rf apps/web/dist
bun --cwd apps/web build < /dev/null
echo STAGE_CODE_OK`;
}

export function renderOpenFirewallPortsScript(ports: number[]): string {
  const uniq = [...new Set(ports.filter((p) => p > 0))];
  const allow = uniq.map((p) => `ufw allow ${p}/tcp || true`).join("\n");
  return `set -e
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi active; then
${allow}
fi
echo UFW_OK
`;
}

export function renderResolvePanelTlsScript(panelHost: string): string {
  const safe = safeTlsFileHost(panelHost);
  const leCert = `/etc/letsencrypt/live/${panelHost}/fullchain.pem`;
  const leKey = `/etc/letsencrypt/live/${panelHost}/privkey.pem`;
  const selfCert = `/etc/vpn-manager/tls/${safe}.crt`;
  const selfKey = `/etc/vpn-manager/tls/${safe}.key`;
  const hostEsc = panelHost.replace(/'/g, "'\\''");
  const disableAcme = process.env.VPN_MANAGER_PANEL_TRANSFER_DISABLE_ACME === "1";
  const acmeBlock = disableAcme
    ? ""
    : `
if ! openssl x509 -checkend 86400 -noout -in "$LE_CERT" 2>/dev/null; then
  if command -v certbot >/dev/null 2>&1; then
    certbot certonly --nginx --non-interactive --agree-tos --register-unsafely-without-email -d '${hostEsc}' < /dev/null 2>/dev/null || \\
    certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email -d '${hostEsc}' < /dev/null 2>/dev/null || true
  fi
fi`;
  return `set -euo pipefail
LE_CERT='${leCert.replace(/'/g, "'\\''")}'
LE_KEY='${leKey.replace(/'/g, "'\\''")}'
SELF_CERT='${selfCert.replace(/'/g, "'\\''")}'
SELF_KEY='${selfKey.replace(/'/g, "'\\''")}'
if [ -f "$LE_CERT" ] && [ -f "$LE_KEY" ] && openssl x509 -checkend 86400 -noout -in "$LE_CERT" 2>/dev/null; then
  echo SSL_CERT=$LE_CERT
  echo SSL_KEY=$LE_KEY
  echo SSL_SELF_SIGNED=0
  exit 0
fi
${acmeBlock}
if [ -f "$LE_CERT" ] && [ -f "$LE_KEY" ]; then
  echo SSL_CERT=$LE_CERT
  echo SSL_KEY=$LE_KEY
  echo SSL_SELF_SIGNED=0
  exit 0
fi
if [ ! -d /etc/vpn-manager/tls ]; then install -d -m 700 /etc/vpn-manager/tls; else mkdir -p /etc/vpn-manager/tls; fi
if [ -f "$SELF_CERT" ] && [ -f "$SELF_KEY" ] && openssl x509 -checkend 86400 -noout -in "$SELF_CERT" 2>/dev/null; then
  echo SSL_CERT=$SELF_CERT
  echo SSL_KEY=$SELF_KEY
  echo SSL_SELF_SIGNED=1
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \\
  -subj "/CN=${hostEsc}" \\
  -addext "subjectAltName=DNS:${hostEsc}" \\
  -keyout "$SELF_KEY" \\
  -out "$SELF_CERT" < /dev/null
chmod 600 "$SELF_KEY"
echo SSL_CERT=$SELF_CERT
echo SSL_KEY=$SELF_KEY
echo SSL_SELF_SIGNED=1
if command -v certbot >/dev/null 2>&1; then
  systemctl enable certbot.timer 2>/dev/null || true
fi
`;
}

/** Copy a local Let's Encrypt tree for hostname to target paths (remote script runs on target). */
export function renderInstallCopiedTlsScript(opts: {
  hostname: string;
  certBodyB64: string;
  keyBodyB64: string;
  renewalTreeTarB64?: string;
}): string {
  const safe = safeTlsFileHost(opts.hostname);
  const dir = `/etc/vpn-manager/tls/imported-${safe}`;
  const dirEsc = dir.replace(/'/g, "'\\''");
  const safeHost = opts.hostname.replace(/'/g, "'\\''");
  const renewalBlock = opts.renewalTreeTarB64
    ? `
if command -v tar >/dev/null 2>&1; then
  mkdir -p /etc/letsencrypt
  echo '${opts.renewalTreeTarB64}' | base64 -d | tar -xzf - -C /etc/letsencrypt
  find /etc/letsencrypt -type f \\( -name 'privkey*.pem' -o -path '*/accounts/*/*' \\) -exec chmod 600 {} + 2>/dev/null || true
  echo RENEWAL_TREE=restored
else
  echo RENEWAL_TREE=skipped_no_tar
fi`
    : "\necho RENEWAL_TREE=not_copied";
  return `set -euo pipefail
install -d -m 755 '${dirEsc}'
echo '${opts.certBodyB64}' | base64 -d > '${dirEsc}/fullchain.pem'
echo '${opts.keyBodyB64}' | base64 -d > '${dirEsc}/privkey.pem'
chmod 644 '${dirEsc}/fullchain.pem'
chmod 600 '${dirEsc}/privkey.pem'
${renewalBlock}
LE_LIVE=/etc/letsencrypt/live/'${safeHost}'
if [ -f "$LE_LIVE/fullchain.pem" ] && [ -f "$LE_LIVE/privkey.pem" ]; then
  chmod 600 "$LE_LIVE/privkey.pem" 2>/dev/null || true
  echo SSL_CERT=$LE_LIVE/fullchain.pem
  echo SSL_KEY=$LE_LIVE/privkey.pem
else
  echo SSL_CERT=${dir}/fullchain.pem
  echo SSL_KEY=${dir}/privkey.pem
fi
if command -v certbot >/dev/null 2>&1; then
  systemctl enable --now certbot.timer 2>/dev/null || echo CERTBOT_TIMER_WARN=1
fi
echo SSL_SELF_SIGNED=0
`;
}

export function renderPanelNginxWithTls(input: {
  panelHost: string;
  panelPort: number;
  appPort: number;
  webBasePathSlug: string;
  sslCertPath: string;
  sslKeyPath: string;
  sni443Front?: { enabled: boolean; backendPort: number };
  listenSslStyle?: NginxListenSslStyle;
}): { vhostPath: string; vhost: string } {
  const vhostPath = PANEL_NGINX_VHOST_PATH;
  const vhost = renderPanelNginxVhost({
    panelHost: input.panelHost,
    panelPort: input.panelPort,
    appPort: input.appPort,
    webBasePathSlug: input.webBasePathSlug,
    sslCertPath: input.sslCertPath,
    sslKeyPath: input.sslKeyPath,
    sni443Front: input.sni443Front,
    listenSslStyle: input.listenSslStyle,
  });
  return { vhostPath, vhost };
}