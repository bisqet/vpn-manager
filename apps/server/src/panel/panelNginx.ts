import { isIP } from "node:net";
import { webBasePathPrefix } from "../security/webBasePath";

export const PANEL_NGINX_VHOST_PATH = "/etc/nginx/sites-available/vpn-manager";
export const PANEL_NGINX_ENABLED_LINK = "/etc/nginx/sites-enabled/vpn-manager";
export const SUBSCRIPTION_NGINX_VHOST_PATH = "/etc/nginx/conf.d/vpn-manager-sub-domain.conf";
export const MGMT_TUNNEL_NGINX_SNIPPET_PATH = "/etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf";

export type PanelNginxVhostInput = {
  panelHost: string;
  panelPort: number;
  appPort: number;
  webBasePathSlug: string;
  sslCertPath?: string | null;
  sslKeyPath?: string | null;
};

/** Hostname for a subscription TLS vhost, or null when URL is missing, invalid, or an IP literal. */
export function parseSubscriptionNginxHostname(subscriptionBaseUrl: string): string | null {
  const trimmed = subscriptionBaseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.trim();
    if (!host || isIP(host)) return null;
    return host;
  } catch {
    return null;
  }
}

export function parseSubscriptionNginxPorts(subscriptionBaseUrl: string): number[] {
  const ports = new Set<number>([443, 8443]);
  try {
    const parsed = new URL(subscriptionBaseUrl.trim());
    if (parsed.port) {
      ports.add(Number(parsed.port));
    }
  } catch {
    /* ignore */
  }
  return [...ports].sort((a, b) => a - b);
}

/** @deprecated Use SUBSCRIPTION_NGINX_VHOST_PATH */
export function subscriptionNginxVhostPath(_subHost: string): string {
  return SUBSCRIPTION_NGINX_VHOST_PATH;
}

/** @deprecated Use PANEL_NGINX_VHOST_PATH */
export function panelNginxVhostPath(_panelHost: string): string {
  return PANEL_NGINX_VHOST_PATH;
}

export function shouldProvisionSubscriptionNginxVhost(opts: {
  subHost: string;
  panelHost: string;
  panelPort: number;
}): boolean {
  return opts.subHost !== opts.panelHost || opts.panelPort !== 443;
}

const UPGRADE_MAP = `map $http_upgrade $connection_upgrade {
  default upgrade;
  '' close;
}
`;

export function renderPanelNginxVhost(input: PanelNginxVhostInput): string {
  const slug = input.webBasePathSlug;
  const certPath = input.sslCertPath ?? `/etc/letsencrypt/live/${input.panelHost}/fullchain.pem`;
  const keyPath = input.sslKeyPath ?? `/etc/letsencrypt/live/${input.panelHost}/privkey.pem`;
  const proxyBlock = `    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;`;

  if (slug === "") {
    return `${UPGRADE_MAP}
# vpn-manager panel (generated)
server {
  listen ${input.panelPort} ssl http2;
  listen [::]:${input.panelPort} ssl http2;
  server_name ${input.panelHost};
  server_tokens off;

  ssl_certificate ${certPath};
  ssl_certificate_key ${keyPath};
  ssl_protocols TLSv1.2 TLSv1.3;

  location / {
    proxy_pass http://127.0.0.1:${input.appPort}/;
${proxyBlock}
  }
}
`;
  }

  const base = `/${slug}`;
  const baseSlash = `${base}/`;
  return `${UPGRADE_MAP}
# vpn-manager panel (generated)
server {
  listen ${input.panelPort} ssl http2;
  listen [::]:${input.panelPort} ssl http2;
  server_name ${input.panelHost};
  server_tokens off;

  ssl_certificate ${certPath};
  ssl_certificate_key ${keyPath};
  ssl_protocols TLSv1.2 TLSv1.3;

  location = / {
    return 404;
  }

  location = ${base} {
    return 301 ${baseSlash};
  }

  location ^~ ${baseSlash} {
    proxy_pass http://127.0.0.1:${input.appPort}${baseSlash};
${proxyBlock}
  }
}
`;
}

export type SubscriptionNginxVhostInput = {
  subHost: string;
  appPort: number;
  sslCertPath: string;
  sslKeyPath: string;
  subscriptionBaseUrl: string;
  includeMgmtTunnelSnippet?: boolean;
};

export function renderSubscriptionNginxVhost(input: SubscriptionNginxVhostInput): string {
  const ports = parseSubscriptionNginxPorts(input.subscriptionBaseUrl);
  const listenLines = ports
    .flatMap((p) => [
      `  listen ${p} ssl http2;`,
      `  listen [::]:${p} ssl http2;`,
    ])
    .join("\n");
  const proxyCommon = `    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;`;
  const mgmtInclude = input.includeMgmtTunnelSnippet
    ? `    include ${MGMT_TUNNEL_NGINX_SNIPPET_PATH};\n`
    : "";
  return `# vpn-manager subscription (generated)
server {
${listenLines}
  server_name ${input.subHost};
  server_tokens off;

  ssl_certificate ${input.sslCertPath};
  ssl_certificate_key ${input.sslKeyPath};
  ssl_protocols TLSv1.2 TLSv1.3;

  location = / {
    return 404;
  }

  location ^~ /sub/ {
    proxy_pass http://127.0.0.1:${input.appPort}/sub/;
${proxyCommon}
  }
${mgmtInclude}
}
`;
}

export type NginxFilePatch = {
  path: string;
  contentB64: string;
  mode?: string;
  symlinkTarget?: string;
};

export function renderTransactionalNginxApplyScript(patches: NginxFilePatch[]): string {
  const writeBlocks = patches.map((p, i) => {
    const pathEsc = p.path.replace(/'/g, "'\\''");
    const parent = p.path.replace(/\/[^/]+$/, "") || "/";
    const parentEsc = parent.replace(/'/g, "'\\''");
    const mode = p.mode ?? "644";
    let block = `install -d -m 755 '${parentEsc}'
_bak_${i}=$(mktemp /tmp/vpnmgr-ngx-bak.XXXXXX)
if [ -e '${pathEsc}' ] || [ -L '${pathEsc}' ]; then
  if [ -L '${pathEsc}' ]; then readlink '${pathEsc}' > "$_bak_${i}"; else cp -a '${pathEsc}' "$_bak_${i}"; fi
fi
_tmp_${i}=$(mktemp '${parentEsc}/.vpnmgr-ngx.XXXXXX')
echo '${p.contentB64}' | base64 -d > "$_tmp_${i}"
chmod ${mode} "$_tmp_${i}"
mv -f "$_tmp_${i}" '${pathEsc}'`;
    if (p.symlinkTarget) {
      const linkEsc = p.symlinkTarget.replace(/'/g, "'\\''");
      block += `\nrm -f '${linkEsc}'\nln -sf '${pathEsc}' '${linkEsc}'`;
    }
    return block;
  });
  const restoreBlocks = patches
    .map((p, i) => {
      const pathEsc = p.path.replace(/'/g, "'\\''");
      return `if [ -f "$_bak_${i}" ]; then
  if [ -L '${pathEsc}' ] || head -c1 "$_bak_${i}" 2>/dev/null | grep -q .; then
    rm -f '${pathEsc}'
    if [ -L '${pathEsc}' ] 2>/dev/null; then :; fi
  fi
  if [ -s "$_bak_${i}" ] && ! grep -q '/' "$_bak_${i}" 2>/dev/null; then
    rm -f '${pathEsc}'; ln -sf "$(cat "$_bak_${i}")" '${pathEsc}'
  elif [ -s "$_bak_${i}" ]; then
    cp -a "$_bak_${i}" '${pathEsc}' || rm -f '${pathEsc}'
  else
    rm -f '${pathEsc}'
  fi
  rm -f "$_bak_${i}"
fi`;
    })
    .join("\n");
  return `set -euo pipefail
restore_nginx_state() {
${restoreBlocks}
nginx -t && systemctl reload nginx 2>/dev/null || systemctl start nginx 2>/dev/null || true
}
trap 'restore_nginx_state' ERR
install -d -m 755 /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/snippets
${writeBlocks.join("\n")}
if ! nginx -t; then
  restore_nginx_state
  trap - ERR
  exit 1
fi
if systemctl is-active nginx >/dev/null 2>&1; then
  systemctl reload nginx
else
  systemctl start nginx
fi
trap - ERR
echo NGINX_OK
`;
}

export function renderLegacyNginxCleanupPaths(): string[] {
  return [
    "/etc/nginx/sites-available/vpn-manager-panel-*.conf",
    "/etc/nginx/sites-enabled/vpn-manager-panel-*.conf",
    "/etc/nginx/conf.d/vpn-manager-sub-*.conf",
  ];
}

export function renderRemoveLegacyNginxGlobsScript(): string {
  return `set -e
shopt -s nullglob
for g in /etc/nginx/sites-available/vpn-manager-panel-*.conf /etc/nginx/sites-enabled/vpn-manager-panel-*.conf; do
  [ -e "$g" ] || continue
  case "$(basename "$g")" in vpn-manager) continue ;; esac
  rm -f "$g"
done
for g in /etc/nginx/conf.d/vpn-manager-sub-*.conf; do
  [ -e "$g" ] || continue
  case "$(basename "$g")" in vpn-manager-sub-domain.conf|vpn-manager-subs.conf) continue ;; esac
  rm -f "$g"
done
`;
}

export function renderNginxVhostsRollbackScript(vhostPaths: string[]): string {
  const rmLines = vhostPaths.map((p) => `rm -f '${p.replace(/'/g, "'\\''")}'`);
  return `set -e
${rmLines.join("\n")} || true
nginx -t && systemctl reload nginx || true
`;
}

export function renderPanelNginxRollbackScript(vhostPath: string | string[]): string {
  const paths = Array.isArray(vhostPath) ? vhostPath : [vhostPath];
  return renderNginxVhostsRollbackScript(paths);
}

/** @deprecated use renderTransactionalNginxApplyScript */
export type NginxVhostApplyEntry = {
  vhostPath: string;
  vhostContentB64: string;
  linkInSitesEnabled?: boolean;
};

export function renderNginxVhostsApplyScript(entries: NginxVhostApplyEntry[]): string {
  const patches: NginxFilePatch[] = entries.map((e) => ({
    path: e.vhostPath,
    contentB64: e.vhostContentB64,
    mode: "644",
    ...(e.linkInSitesEnabled !== false
      ? { symlinkTarget: `/etc/nginx/sites-enabled/${e.vhostPath.split("/").pop()}` }
      : {}),
  }));
  return `${renderRemoveLegacyNginxGlobsScript()}\n${renderTransactionalNginxApplyScript(patches)}`;
}

export function renderPanelNginxApplyScript(vhostPath: string, vhostContentB64: string): string {
  return renderNginxVhostsApplyScript([
    { vhostPath, vhostContentB64, linkInSitesEnabled: true },
  ]);
}

export function panelPublicHealthCheckPath(slug: string): string {
  return `${webBasePathPrefix(slug)}api/auth/me`;
}