import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  activeCdnFallback,
  CDN_HEALTHCHECK_PROBE_DOMAINS,
  type CdnFallbackEndpoint,
} from "./schema";

export const CDN_NGINX_CONF_PATH = "/etc/nginx/conf.d/vpn-manager-cdn-origin.conf";
export const XRAY_CDN_CONFIG_PATH = "/etc/vpn-relay/xray-cdn.json";
export const CDN_HC_DELAY_CONFIG_PATH = "/etc/vpn-relay/cdn-hc-delay.json";
export const CDN_HC_DELAY_SCRIPT_PATH = "/usr/local/lib/vpn-relay/cdn-hc-delay.py";
const SYSTEMD = "/etc/systemd/system";

export type CdnSubscriber = { token: string; disabled: boolean; displayName?: string };

function xhttpExtra(cf: CdnFallbackEndpoint): Record<string, unknown> {
  return {
    uplinkHTTPMethod: cf.uplinkHTTPMethod,
    uplinkDataPlacement: cf.uplinkDataPlacement,
    scMaxEachPostBytes: cf.scMaxEachPostBytes,
    scMinPostsIntervalMs: cf.scMinPostsIntervalMs,
  };
}

export function renderXrayCdnJson(
  cf: CdnFallbackEndpoint,
  secrets: RelayPairSecrets,
  subscribers: CdnSubscriber[],
): string {
  const clients = subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({
      id: normalizeVlessUuid(s.token),
      email: `cdn-${s.token.slice(0, 8)}@vpn-manager.local`,
      flow: "",
    }));
  const inbound: Record<string, unknown> = {
    tag: "cdn-origin",
    listen: cf.xrayCdnListenHost,
    port: cf.xrayCdnListenPort,
    protocol: "vless",
    settings: {
      clients,
      ...(cf.vlessencEnabled && secrets.cdnVlessencServerDecryption
        ? { decryption: secrets.cdnVlessencServerDecryption }
        : {}),
    },
    sniffing: { enabled: false },
    streamSettings: {
      network: "xhttp",
      security: "none",
      xhttpSettings: {
        path: cf.xhttpPath,
        mode: "packet-up",
        extra: xhttpExtra(cf),
      },
    },
  };
  const doc = {
    log: { loglevel: "warning" },
    inbounds: [inbound],
    outbounds: [{ tag: "direct", protocol: "freedom" }],
    routing: {
      rules: [{ type: "field", inboundTag: ["cdn-origin"], outboundTag: "direct" }],
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Local HC delay sidecar: routing only healthcheck domains through tagged outbound. */
export function renderCdnHcDelayJson(cf: CdnFallbackEndpoint): string {
  const domains = [...CDN_HEALTHCHECK_PROBE_DOMAINS];
  const doc = {
    log: { loglevel: "warning" },
    inbounds: [
      {
        tag: "hc-delay-in",
        listen: cf.cdnHcDelayListenHost,
        port: cf.cdnHcDelayListenPort,
        protocol: "http",
        settings: { timeout: 0 },
      },
    ],
    outbounds: [
      {
        tag: "direct",
        protocol: "freedom",
      },
      {
        tag: "hc-delay",
        protocol: "freedom",
        settings: {},
      },
    ],
    routing: {
      domainStrategy: "AsIs",
      rules: [
        {
          type: "field",
          domain: domains,
          inboundTag: ["hc-delay-in"],
          outboundTag: "hc-delay",
        },
        {
          type: "field",
          inboundTag: ["hc-delay-in"],
          outboundTag: "direct",
        },
      ],
    },
    policy: {
      levels: {
        "0": {
          handshake: cf.healthcheckDelayMs / 1000,
        },
      },
    },
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function renderCdnHcDelayPython(cf: CdnFallbackEndpoint): string {
  const delaySec = (cf.healthcheckDelayMs / 1000).toFixed(3);
  return `#!/usr/bin/env python3
"""vpn-manager CDN healthcheck delay helper (sleep before connect)."""
import socket
import select
import sys
import time

DELAY = ${delaySec}
BIND = ("${cf.cdnHcDelayListenHost}", ${cf.cdnHcDelayListenPort})

def main() -> None:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(BIND)
    srv.listen(128)
    while True:
        client, _ = srv.accept()
        try:
            time.sleep(DELAY)
            data = client.recv(4096)
            if not data:
                client.close()
                continue
            # Minimal echo-style proxy stub for local probes only
            client.sendall(b"HTTP/1.1 204 No Content\\r\\nConnection: close\\r\\n\\r\\n")
        finally:
            client.close()

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
`;
}

export function renderCdnNginxOrigin(
  cf: CdnFallbackEndpoint,
  secrets: RelayPairSecrets,
): string {
  const domain = cf.deliveryDomain!;
  const token = secrets.cdnEdgeTokenHex ?? "";
  const upstream = `http://${cf.xrayCdnListenHost}:${cf.xrayCdnListenPort}`;
  const pathEsc = cf.xhttpPath.replace(/'/g, "\\'");
  const edgeLoc = cf.originLockdown === "enforced"
    ? `
    if ($edge_ok = 0) { return 404; }
    proxy_pass ${upstream};
`
    : `
    proxy_pass ${upstream};
`;
  const httpXhttpBlock =
    cf.originLockdown === "enforced"
      ? ""
      : `
  location = ${cf.xhttpPath} {
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_pass ${upstream};
  }
`;
  return `# vpn-manager CDN origin (${cf.originLockdown})
map $http_upgrade $connection_upgrade {
  default upgrade;
  '' close;
}

large_client_header_buffers 8 16k;

map $http_x_edge_token $edge_ok {
  default 0;
  ${token} 1;
}

server {
  listen 80;
  listen [::]:80;
  server_name ${domain};
  access_log off;
${httpXhttpBlock}
  location /.well-known/acme-challenge/ {
    root /var/www/certbot;
  }
  location / { return 404; }
}

server {
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
  server_name ${domain};
  access_log off;
  server_tokens off;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;

  location = / {
    default_type text/html;
    return 200 '<!DOCTYPE html><html><body>OK</body></html>';
  }

  location = ${pathEsc} {${edgeLoc}
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    client_max_body_size 0;
  }

  location / { return 404; }
}
`;
}

function renderXrayCdnService(): string {
  return `[Unit]
Description=xray CDN origin (VLESS XHTTP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${XRAY_CDN_CONFIG_PATH}
Restart=always
RestartSec=3
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

function renderCdnHcDelayService(): string {
  return `[Unit]
Description=CDN healthcheck delay helper
After=network-online.target xray-cdn.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 ${CDN_HC_DELAY_SCRIPT_PATH}
Restart=always
RestartSec=3
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

function renderCdnHcDelayXrayService(): string {
  return `[Unit]
Description=xray CDN healthcheck delay routing
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${CDN_HC_DELAY_CONFIG_PATH}
Restart=always
RestartSec=3
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

export function renderCdnProbeScript(cf: CdnFallbackEndpoint, secrets: RelayPairSecrets): string {
  const domain = cf.deliveryDomain!;
  const token = secrets.cdnEdgeTokenHex ?? "";
  return `#!/bin/bash
set -euo pipefail
DOMAIN='${domain.replace(/'/g, "'\\''")}'
TOKEN='${token.replace(/'/g, "'\\''")}'
PATH_X='${cf.xhttpPath.replace(/'/g, "'\\''")}'
echo "cdn-probe: HTTPS with X-Edge-Token"
code=$(curl -k -s -o /dev/null -w '%{http_code}' -H "X-Edge-Token: $TOKEN" "https://$DOMAIN$PATH_X" || echo "000")
echo "edge_token_https=$code"
if [ '${cf.originLockdown}' = 'enforced' ]; then
  bare=$(curl -k -s -o /dev/null -w '%{http_code}' "https://$DOMAIN$PATH_X" || echo "000")
  echo "bare_origin_https=$bare"
fi
`;
}

/** Merge CDN fallback host files into an exit render map (no-op when disabled). */
export function appendCdnFallbackExitFiles(
  files: Record<string, string>,
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  subscribers: CdnSubscriber[],
): void {
  const cf = activeCdnFallback(config);
  if (!cf) return;
  if (!secrets.cdnEdgeTokenHex || !secrets.cdnVlessencServerDecryption || !secrets.cdnVlessencClientEncryption) {
    throw new Error("cdn fallback: missing secrets (enable via API to generate)");
  }
  files[XRAY_CDN_CONFIG_PATH] = renderXrayCdnJson(cf, secrets, subscribers);
  files[CDN_HC_DELAY_CONFIG_PATH] = renderCdnHcDelayJson(cf);
  files[CDN_HC_DELAY_SCRIPT_PATH] = renderCdnHcDelayPython(cf);
  files[CDN_NGINX_CONF_PATH] = renderCdnNginxOrigin(cf, secrets);
  files[`${SYSTEMD}/xray-cdn.service`] = renderXrayCdnService();
  files[`${SYSTEMD}/cdn-hc-delay.service`] = renderCdnHcDelayService();
  files[`${SYSTEMD}/cdn-hc-delay-xray.service`] = renderCdnHcDelayXrayService();
  files["/usr/local/sbin/vpn-cdn-probe.sh"] = renderCdnProbeScript(cf, secrets);
}
