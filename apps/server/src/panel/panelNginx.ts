export type PanelNginxVhostInput = {
  panelHost: string;
  panelPort: number;
  appPort: number;
  webBasePathSlug: string;
  sslCertPath?: string | null;
  sslKeyPath?: string | null;
};

export function panelNginxVhostPath(panelHost: string): string {
  const safe = panelHost.replace(/[^a-zA-Z0-9.-]/g, "_");
  return `/etc/nginx/sites-available/vpn-manager-panel-${safe}.conf`;
}

export function renderPanelNginxVhost(input: PanelNginxVhostInput): string {
  const slug = input.webBasePathSlug;
  const prefix = slug === "" ? "" : `/${slug}`;
  const locationPath = prefix === "" ? "/" : `${prefix}/`;
  const certPath = input.sslCertPath ?? `/etc/letsencrypt/live/${input.panelHost}/fullchain.pem`;
  const keyPath = input.sslKeyPath ?? `/etc/letsencrypt/live/${input.panelHost}/privkey.pem`;
  return `# vpn-manager panel (generated)
server {
  listen ${input.panelPort} ssl http2;
  listen [::]:${input.panelPort} ssl http2;
  server_name ${input.panelHost};

  ssl_certificate ${certPath};
  ssl_certificate_key ${keyPath};

  location ${locationPath} {
    proxy_pass http://127.0.0.1:${input.appPort}${prefix === "" ? "/" : `${prefix}/`};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
  }
}
`;
}

export function renderPanelNginxApplyScript(vhostPath: string, vhostContentB64: string): string {
  const escaped = vhostPath.replace(/'/g, "'\\''");
  const enabled = `/etc/nginx/sites-enabled/${vhostPath.split("/").pop()}`;
  const enabledEsc = enabled.replace(/'/g, "'\\''");
  return `set -euo pipefail
install -d -m 755 /etc/nginx/sites-available /etc/nginx/sites-enabled
tmp=$(mktemp /etc/nginx/sites-available/panel.XXXXXX)
echo '${vhostContentB64}' | base64 -d > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" '${escaped}'
ln -sf '${escaped}' '${enabledEsc}'
nginx -t
systemctl reload nginx
echo NGINX_OK
`;
}

export function renderPanelNginxRollbackScript(vhostPath: string): string {
  const escaped = vhostPath.replace(/'/g, "'\\''");
  const base = vhostPath.split("/").pop() ?? "";
  const enabledEsc = `/etc/nginx/sites-enabled/${base}`.replace(/'/g, "'\\''");
  return `set -e
rm -f '${escaped}' '${enabledEsc}' || true
nginx -t && systemctl reload nginx || true
`;
}