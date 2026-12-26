import { isIP } from "node:net";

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

export function subscriptionNginxVhostPath(subHost: string): string {
  const safe = subHost.replace(/[^a-zA-Z0-9.-]/g, "_");
  return `/etc/nginx/conf.d/vpn-manager-sub-${safe}.conf`;
}

export type SubscriptionNginxVhostInput = {
  subHost: string;
  appPort: number;
  sslCertPath: string;
  sslKeyPath: string;
};

export function renderSubscriptionNginxVhost(input: SubscriptionNginxVhostInput): string {
  const proxyCommon = `    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;`;
  return `# vpn-manager subscription (generated)
server {
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
  server_name ${input.subHost};

  ssl_certificate ${input.sslCertPath};
  ssl_certificate_key ${input.sslKeyPath};

  location /sub/ {
    proxy_pass http://127.0.0.1:${input.appPort}/sub/;
${proxyCommon}
  }

  location / {
    proxy_pass http://127.0.0.1:${input.appPort}/;
${proxyCommon}
  }
}
`;
}

export function shouldProvisionSubscriptionNginxVhost(opts: {
  subHost: string;
  panelHost: string;
  panelPort: number;
}): boolean {
  return opts.subHost !== opts.panelHost || opts.panelPort !== 443;
}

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

export type NginxVhostApplyEntry = {
  vhostPath: string;
  vhostContentB64: string;
  linkInSitesEnabled?: boolean;
};

export function renderNginxVhostsApplyScript(entries: NginxVhostApplyEntry[]): string {
  const writeBlocks = entries.map((entry) => {
    const escaped = entry.vhostPath.replace(/'/g, "'\\''");
    const dir =
      entry.linkInSitesEnabled === false
        ? entry.vhostPath.replace(/\/[^/]+$/, "")
        : "/etc/nginx/sites-available";
    const dirEsc = dir.replace(/'/g, "'\\''");
    let block = `install -d -m 755 '${dirEsc}'
tmp=$(mktemp '${dirEsc}/vpn-mgr.XXXXXX')
echo '${entry.vhostContentB64}' | base64 -d > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" '${escaped}'`;
    if (entry.linkInSitesEnabled !== false) {
      const enabled = `/etc/nginx/sites-enabled/${entry.vhostPath.split("/").pop()}`;
      const enabledEsc = enabled.replace(/'/g, "'\\''");
      block += `\nln -sf '${escaped}' '${enabledEsc}'`;
    }
    return block;
  });
  return `set -euo pipefail
install -d -m 755 /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/nginx/conf.d
${writeBlocks.join("\n")}
nginx -t
systemctl reload nginx
echo NGINX_OK
`;
}

export function renderPanelNginxApplyScript(vhostPath: string, vhostContentB64: string): string {
  return renderNginxVhostsApplyScript([
    { vhostPath, vhostContentB64, linkInSitesEnabled: true },
  ]);
}

export function renderNginxVhostsRollbackScript(vhostPaths: string[]): string {
  const rmLines = vhostPaths.flatMap((vhostPath) => {
    const escaped = vhostPath.replace(/'/g, "'\\''");
    const lines = [`rm -f '${escaped}'`];
    if (vhostPath.includes("/sites-available/")) {
      const base = vhostPath.split("/").pop() ?? "";
      const enabledEsc = `/etc/nginx/sites-enabled/${base}`.replace(/'/g, "'\\''");
      lines.push(`rm -f '${enabledEsc}'`);
    }
    return lines;
  });
  return `set -e
${rmLines.join("\n")} || true
nginx -t && systemctl reload nginx || true
`;
}

export function renderPanelNginxRollbackScript(vhostPath: string | string[]): string {
  const paths = Array.isArray(vhostPath) ? vhostPath : [vhostPath];
  return renderNginxVhostsRollbackScript(paths);
}