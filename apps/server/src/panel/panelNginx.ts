import { isIP } from "node:net";
import { renderFrontAwareHttpsListenLines } from "../relay/sni443/panelListen";
import {
  renderNginxSslListenBlock,
  type NginxListenSslStyle,
} from "../nginx/vpnManagerNginx";
import {
  MGMT_TUNNEL_NGINX_BEGIN,
  MGMT_TUNNEL_NGINX_END,
  buildMgmtTunnelNginxIncludeLines,
} from "../vpn/mgmtTunnelNginxApply";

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
  sni443Front?: { enabled: boolean; backendPort: number };
  /** Derived from target nginx -v when available; defaults to legacy listen … http2. */
  listenSslStyle?: NginxListenSslStyle;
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

function panelListenLines(input: PanelNginxVhostInput): string {
  const listenStyle = input.listenSslStyle ?? "legacy_http2_on_listen";
  if (input.panelPort === 443 && input.sni443Front?.enabled) {
    const block = renderFrontAwareHttpsListenLines({
      frontEnabled: true,
      backendPort: input.sni443Front.backendPort,
      listenSslStyle: listenStyle,
    });
    if (listenStyle === "modern_http2_directive") {
      return `${block}\n  http2 on;`;
    }
    return block;
  }
  return renderNginxSslListenBlock({
    ports: [input.panelPort],
    style: listenStyle,
    indent: "  ",
  });
}

export function renderPanelNginxVhost(input: PanelNginxVhostInput): string {
  const slug = input.webBasePathSlug;
  const certPath = input.sslCertPath ?? `/etc/letsencrypt/live/${input.panelHost}/fullchain.pem`;
  const keyPath = input.sslKeyPath ?? `/etc/letsencrypt/live/${input.panelHost}/privkey.pem`;
  const listenBlock = panelListenLines(input);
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
  ${listenBlock}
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
  ${listenBlock}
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
  /** When true, nginx uses the subcache loopback server as backup upstream (only if installed). */
  subscriptionCacheFallbackEnabled?: boolean;
  /** Static subscription cache (vpn-manager-subcache) loopback port; nginx uses it as backup upstream. */
  subscriptionCachePort?: number;
  sslCertPath: string;
  sslKeyPath: string;
  subscriptionBaseUrl: string;
  includeMgmtTunnelSnippet?: boolean;
  /** When the entry host sni443 stream front owns public :443. */
  sni443Front?: { enabled: boolean; backendPort: number };
  listenSslStyle?: NginxListenSslStyle;
};

export function renderSubscriptionNginxVhost(input: SubscriptionNginxVhostInput): string {
  const ports = parseSubscriptionNginxPorts(input.subscriptionBaseUrl);
  const listenStyle = input.listenSslStyle ?? "legacy_http2_on_listen";
  const front = input.sni443Front;
  const listenParts: string[] = [];
  if (front?.enabled && ports.includes(443)) {
    listenParts.push(
      renderFrontAwareHttpsListenLines({
        frontEnabled: true,
        backendPort: front.backendPort,
        listenSslStyle: listenStyle,
      }),
    );
  }
  const otherPorts = ports.filter((p) => !(p === 443 && front?.enabled));
  if (otherPorts.length > 0) {
    listenParts.push(
      renderNginxSslListenBlock({
        ports: otherPorts,
        style: listenStyle,
        indent: "  ",
      }),
    );
  } else if (listenStyle === "modern_http2_directive" && front?.enabled) {
    listenParts.push("  http2 on;");
  }
  const listenLines = listenParts.join("\n");
  const proxyCommon = `    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;`;
  const mgmtInclude = input.includeMgmtTunnelSnippet
    ? `    ${MGMT_TUNNEL_NGINX_BEGIN}\n${buildMgmtTunnelNginxIncludeLines()}\n    ${MGMT_TUNNEL_NGINX_END}\n`
    : "";
  const cachePort = input.subscriptionCachePort ?? 3010;
  const upstreamBlock = input.subscriptionCacheFallbackEnabled
    ? `upstream vpn_manager_sub_backend {
  server 127.0.0.1:${input.appPort};
  server 127.0.0.1:${cachePort} backup;
}
`
    : "";
  const proxyTarget = input.subscriptionCacheFallbackEnabled
    ? "http://vpn_manager_sub_backend/sub/"
    : `http://127.0.0.1:${input.appPort}/sub/`;
  const nextUpstream = input.subscriptionCacheFallbackEnabled
    ? `    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_connect_timeout 2s;
`
    : "";
  return `# vpn-manager subscription (generated)
${upstreamBlock}
server {
${listenLines}
  server_name ${input.subHost};
  server_tokens off;

  ssl_certificate ${input.sslCertPath};
  ssl_certificate_key ${input.sslKeyPath};
  ssl_protocols TLSv1.2 TLSv1.3;

  location / {
    return 404;
  }

  location ^~ /sub/ {
    proxy_pass ${proxyTarget};
${nextUpstream}${proxyCommon}
  }
${mgmtInclude}
}
`;
}

export const MGMT_CDN_DEDICATED_VHOST_PATH = "/etc/nginx/conf.d/vpn-manager-mgmt-cdn-443.conf";

export function renderMgmtCdnDedicatedNginxVhost(input: {
  serverName: string;
  sslCertPath: string;
  sslKeyPath: string;
  includeMgmtTunnelSnippet: boolean;
  sni443Front?: { enabled: boolean; backendPort: number };
  listenSslStyle?: NginxListenSslStyle;
}): string {
  const listenStyle = input.listenSslStyle ?? "legacy_http2_on_listen";
  const mgmtInclude = input.includeMgmtTunnelSnippet
    ? `    ${MGMT_TUNNEL_NGINX_BEGIN}\n${buildMgmtTunnelNginxIncludeLines()}\n    ${MGMT_TUNNEL_NGINX_END}\n`
    : "";
  let listenBlock: string;
  if (input.sni443Front?.enabled) {
    listenBlock = renderFrontAwareHttpsListenLines({
      frontEnabled: true,
      backendPort: input.sni443Front.backendPort,
      listenSslStyle: listenStyle,
    });
    if (listenStyle === "modern_http2_directive") {
      listenBlock = `${listenBlock}\n  http2 on;`;
    }
  } else {
    listenBlock = renderNginxSslListenBlock({
      ports: [443],
      style: listenStyle,
      indent: "  ",
    });
  }
  return `# vpn-manager mgmt CDN (generated)
server {
  ${listenBlock}
  server_name ${input.serverName};
  server_tokens off;

  ssl_certificate ${input.sslCertPath};
  ssl_certificate_key ${input.sslKeyPath};
  ssl_protocols TLSv1.2 TLSv1.3;

  location / {
    return 404;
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
    let block = `mkdir -p '${parentEsc}'
_meta_${i}=$(mktemp /tmp/vpnmgr-ngx-meta.XXXXXX)
_bak_${i}=$(mktemp /tmp/vpnmgr-ngx-bak.XXXXXX)
if [ -L '${pathEsc}' ]; then
  echo symlink > "$_meta_${i}"
  readlink '${pathEsc}' > "$_bak_${i}"
elif [ -f '${pathEsc}' ]; then
  echo file > "$_meta_${i}"
  cp -a '${pathEsc}' "$_bak_${i}"
else
  echo missing > "$_meta_${i}"
  : > "$_bak_${i}"
fi
_tmp_${i}=$(mktemp '${parentEsc}/.vpnmgr-ngx.XXXXXX')
echo '${p.contentB64}' | base64 -d > "$_tmp_${i}"
chmod ${mode} "$_tmp_${i}"
rm -f '${pathEsc}'
mv -f "$_tmp_${i}" '${pathEsc}'`;
    if (p.symlinkTarget) {
      const linkEsc = p.symlinkTarget.replace(/'/g, "'\\''");
      const linkParent = p.symlinkTarget.replace(/\/[^/]+$/, "") || "/";
      const linkParentEsc = linkParent.replace(/'/g, "'\\''");
      block += `
mkdir -p '${linkParentEsc}'
_link_meta_${i}=$(mktemp /tmp/vpnmgr-ngx-meta.XXXXXX)
_link_bak_${i}=$(mktemp /tmp/vpnmgr-ngx-bak.XXXXXX)
if [ -L '${linkEsc}' ]; then
  echo symlink > "$_link_meta_${i}"
  readlink '${linkEsc}' > "$_link_bak_${i}"
elif [ -f '${linkEsc}' ]; then
  echo file > "$_link_meta_${i}"
  cp -a '${linkEsc}' "$_link_bak_${i}"
else
  echo missing > "$_link_meta_${i}"
  : > "$_link_bak_${i}"
fi
rm -f '${linkEsc}'
ln -sf '${pathEsc}' '${linkEsc}'`;
    }
    return block;
  });
  const restoreBlocks = patches
    .map((p, i) => {
      const pathEsc = p.path.replace(/'/g, "'\\''");
      let block = `if [ -f "$_meta_${i}" ]; then
  kind=$(cat "$_meta_${i}")
  rm -f '${pathEsc}'
  if [ "$kind" = symlink ]; then
    ln -sf "$(cat "$_bak_${i}")" '${pathEsc}'
  elif [ "$kind" = file ]; then
    cp -a "$_bak_${i}" '${pathEsc}'
  fi
  rm -f "$_meta_${i}" "$_bak_${i}"
fi`;
      if (p.symlinkTarget) {
        const linkEsc = p.symlinkTarget.replace(/'/g, "'\\''");
        block += `
if [ -f "$_link_meta_${i}" ]; then
  kind=$(cat "$_link_meta_${i}")
  rm -f '${linkEsc}'
  if [ "$kind" = symlink ]; then
    ln -sf "$(cat "$_link_bak_${i}")" '${linkEsc}'
  elif [ "$kind" = file ]; then
    cp -a "$_link_bak_${i}" '${linkEsc}'
  fi
  rm -f "$_link_meta_${i}" "$_link_bak_${i}"
fi`;
      }
      return block;
    })
    .join("\n");
  return `set -euo pipefail
LEGACY_NGX_RESTORE=""
restore_nginx_state() {
${restoreBlocks}
eval "$LEGACY_NGX_RESTORE"
nginx -t && systemctl reload nginx 2>/dev/null || systemctl start nginx 2>/dev/null || true
}
trap 'restore_nginx_state' ERR
mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/snippets
${renderRemoveLegacyNginxGlobsScript()}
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
LEGACY_NGX_RESTORE=""
backup_legacy_nginx_path() {
  local p="$1"
  [ -e "$p" ] || return 0
  local meta bak
  meta=$(mktemp /tmp/vpnmgr-legacy-meta.XXXXXX)
  bak=$(mktemp /tmp/vpnmgr-legacy-bak.XXXXXX)
  if [ -L "$p" ]; then
    echo symlink > "$meta"
    readlink "$p" > "$bak"
  elif [ -f "$p" ]; then
    echo file > "$meta"
    cp -a "$p" "$bak"
  else
    return 0
  fi
  LEGACY_NGX_RESTORE="$LEGACY_NGX_RESTORE
if [ -f '$meta' ]; then
  k=$(cat '$meta')
  rm -f '$p'
  if [ \"\$k\" = symlink ]; then ln -sf \"\$(cat '$bak')\" '$p'; elif [ \"\$k\" = file ]; then cp -a '$bak' '$p'; fi
  rm -f '$meta' '$bak'
fi"
  rm -f "$p"
}
shopt -s nullglob
for g in /etc/nginx/sites-available/vpn-manager-panel-*.conf /etc/nginx/sites-enabled/vpn-manager-panel-*.conf; do
  [ -e "$g" ] || continue
  case "$(basename "$g")" in vpn-manager) continue ;; esac
  backup_legacy_nginx_path "$g"
done
for g in /etc/nginx/conf.d/vpn-manager-sub-*.conf; do
  [ -e "$g" ] || continue
  case "$(basename "$g")" in vpn-manager-sub-domain.conf|vpn-manager-subs.conf) continue ;; esac
  backup_legacy_nginx_path "$g"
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
  return renderTransactionalNginxApplyScript(patches);
}

export function renderPanelNginxApplyScript(vhostPath: string, vhostContentB64: string): string {
  return renderNginxVhostsApplyScript([
    { vhostPath, vhostContentB64, linkInSitesEnabled: true },
  ]);
}

export function panelPublicHealthCheckPath(slug: string): string {
  if (slug === "") return "/api/auth/me";
  return `/${slug}/api/auth/me`;
}

/** Public HTTPS probe URL; `panelPublicUrl` may already include WEB_BASE_PATH. */
export function panelPublicHealthCheckUrl(panelPublicUrl: string, slug: string): string {
  return `${new URL(panelPublicUrl).origin}${panelPublicHealthCheckPath(slug)}`;
}