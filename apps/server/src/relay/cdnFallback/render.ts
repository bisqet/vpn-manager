import { normalizeVlessUuid } from "../relayPanelClientMerge";
import { backboneTier6CdnVlessUuid } from "../xrayTieredBackbone/vlessUuid";
import { usesXrayTieredBackbone } from "../xrayTieredBackbone/transport";
import { xrayCdnStatsPort } from "../relayStatsConfig";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import {
  activeCdnFallback,
  CDN_HEALTHCHECK_PROBE_DOMAINS,
  type CdnFallbackEndpoint,
} from "./schema";

export const CDN_NGINX_CONF_PATH = "/etc/nginx/conf.d/vpn-manager-cdn-origin.conf";
export const XRAY_CDN_CONFIG_PATH = "/etc/vpn-relay/xray-cdn.json";
export function xrayCdnConfigPath(serviceName = "xray-cdn"): string {
  return `/etc/vpn-relay/${serviceName}.json`;
}
export const CDN_HC_DELAY_CONFIG_PATH = "/etc/vpn-relay/cdn-hc-delay.json";
export const CDN_HC_DELAY_SCRIPT_PATH = "/usr/local/lib/vpn-relay/cdn-hc-delay.py";
export const CDN_QUOTA_GUARD_SCRIPT_PATH = "/usr/local/lib/cdn-quota-guard/guard.py";
const SYSTEMD = "/etc/systemd/system";

export type CdnSubscriber = { token: string; disabled: boolean; displayName?: string };

export function xhttpExtra(cf: CdnFallbackEndpoint): Record<string, unknown> {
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
  opts?: { config?: RelayPairConfig },
): string {
  const clients = subscribers
    .filter((s) => !s.disabled)
    .map((s) => ({
      id: normalizeVlessUuid(s.token),
      email: `cdn-${s.token.slice(0, 8)}@vpn-manager.local`,
      flow: "",
    }));
  if (opts?.config && usesXrayTieredBackbone(opts.config) && secrets.cdnEdgeTokenHex?.trim()) {
    const id = backboneTier6CdnVlessUuid(secrets);
    if (!clients.some((c) => c.id === id)) {
      clients.push({
        id,
        email: "backbone-tier6@vpn-manager.local",
        flow: "",
      });
    }
  }
  const inbound: Record<string, unknown> = {
    tag: "cdn-origin",
    listen: cf.xrayCdnListenHost,
    port: cf.xrayCdnListenPort,
    protocol: "vless",
    settings: {
      clients,
      decryption:
        cf.vlessencEnabled && secrets.cdnVlessencServerDecryption
          ? secrets.cdnVlessencServerDecryption
          : "none",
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
    stats: {},
    api: {
      tag: "api",
      listen: `127.0.0.1:${xrayCdnStatsPort(cf.xrayCdnListenPort)}`,
      services: ["StatsService"],
    },
    policy: {
      levels: {
        "0": {
          statsUserUplink: true,
          statsUserDownlink: true,
          statsUserOnline: true,
        },
      },
    },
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

function renderXrayCdnService(configPath = XRAY_CDN_CONFIG_PATH): string {
  return `[Unit]
Description=xray CDN origin (VLESS XHTTP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${configPath}
Restart=always
RestartSec=3
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

export function renderCdnQuotaGuardScript(opts: {
  wanInterface: string;
  serviceName: string;
  monthlyQuotaGb: number;
  port: number;
}): string {
  const iface = opts.wanInterface.replace(/[^a-zA-Z0-9_.-]/g, "") || "ens3";
  const svc = `${opts.serviceName}.service`;
  const limitBytes = Math.round(opts.monthlyQuotaGb * 1_000_000_000);
  const port = Math.trunc(opts.port);
  return `#!/usr/bin/env python3
"""vpn-manager CDN monthly traffic quota guard (nftables counters)."""
import datetime
import json
import os
import subprocess

STATE = "/var/lib/cdn-quota-guard/state.json"
IFACE = "${iface}"
SVC = "${svc}"
PORT = ${port}
DEF_LIMIT = ${limitBytes}

def log(m):
    print(m, flush=True)

def sh(*args, check=False):
    return subprocess.run(args, capture_output=True, text=True, check=check)

def month():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")

def load():
    try:
        with open(STATE) as f:
            return json.load(f)
    except Exception:
        return {
            "month": month(),
            "rx_bytes": 0,
            "tx_bytes": 0,
            "total_bytes": 0,
            "limit_bytes": DEF_LIMIT,
            "stopped_by_quota": False,
            "stopped_at": None,
            "history": [],
        }

def save(s):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    s["updated_at"] = now()
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(s, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, STATE)

def ensure_rules():
    if sh("nft", "list", "table", "inet", "cdnquota").returncode == 0:
        return
    rules = f"""table inet cdnquota {{
  counter cdn_tx {{}}
  counter cdn_rx {{}}
  chain acct_out {{ type filter hook output priority -150; policy accept; oifname "{IFACE}" tcp sport {PORT} counter name "cdn_tx"; }}
  chain acct_in {{ type filter hook input priority -150; policy accept; iifname "{IFACE}" tcp dport {PORT} counter name "cdn_rx"; }}
}}"""
    subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True)
    log("created nft table inet cdnquota")

def read_reset():
    out = sh("nft", "-j", "reset", "counters", "table", "inet", "cdnquota", check=True).stdout
    vals = {}
    for obj in json.loads(out).get("nftables", []):
        c = obj.get("counter")
        if c and "name" in c:
            vals[c["name"]] = c.get("bytes", 0)
    return vals.get("cdn_rx", 0), vals.get("cdn_tx", 0)

def roll(s):
    m = month()
    if s.get("month") != m:
        s.setdefault("history", []).append(
            {k: s.get(k) for k in ("month", "rx_bytes", "tx_bytes", "total_bytes", "stopped_by_quota", "stopped_at")}
        )
        s["history"] = s["history"][-12:]
        s.update(month=m, rx_bytes=0, tx_bytes=0, total_bytes=0)
        log(f"new month {m}: counters reset")
        if s.get("stopped_by_quota"):
            s["stopped_by_quota"] = False
            s["stopped_at"] = None
            sh("systemctl", "enable", "--now", SVC)
            log(f"QUOTA: new month, {SVC} re-enabled and started")

def main():
    s = load()
    s["limit_bytes"] = DEF_LIMIT
    ensure_rules()
    rx, tx = read_reset()
    roll(s)
    s["rx_bytes"] += rx
    s["tx_bytes"] += tx
    s["total_bytes"] = s["rx_bytes"] + s["tx_bytes"]
    if s["total_bytes"] >= s["limit_bytes"]:
        if not s.get("stopped_by_quota"):
            s["stopped_by_quota"] = True
            s["stopped_at"] = now()
            log(f"QUOTA EXCEEDED: {s['total_bytes']} >= {s['limit_bytes']} bytes, stopping {SVC}")
        if sh("systemctl", "is-active", SVC).stdout.strip() == "active":
            sh("systemctl", "stop", SVC)
    save(s)
    log(f"month={s['month']} rx={rx} tx={tx} total={s['total_bytes']} stopped={s['stopped_by_quota']}")

if __name__ == "__main__":
    main()
`;
}

export function renderCdnQuotaGuardService(): string {
  return `[Unit]
Description=CDN (xray-cdn) monthly traffic quota guard
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 ${CDN_QUOTA_GUARD_SCRIPT_PATH}
`;
}

export function renderCdnQuotaGuardTimer(interval = "1h"): string {
  return `[Unit]
Description=Run cdn-quota-guard periodically

[Timer]
OnBootSec=30s
OnUnitActiveSec=${interval}
AccuracySec=5s

[Install]
WantedBy=timers.target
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
  const xrayConfigPath = xrayCdnConfigPath(cf.serviceName);
  const nginxConfPath = `/etc/nginx/conf.d/${cf.nginxConfName}`;
  if (!cf.skipXrayService) {
    files[xrayConfigPath] = renderXrayCdnJson(cf, secrets, subscribers, { config });
    files[`${SYSTEMD}/${cf.serviceName}.service`] = renderXrayCdnService(xrayConfigPath);
  }
  if (!cf.skipNginxOrigin) {
    files[nginxConfPath] = renderCdnNginxOrigin(cf, secrets);
  }
  if (cf.hcDelayEnabled) {
    files[CDN_HC_DELAY_CONFIG_PATH] = renderCdnHcDelayJson(cf);
    files[CDN_HC_DELAY_SCRIPT_PATH] = renderCdnHcDelayPython(cf);
    files[`${SYSTEMD}/cdn-hc-delay.service`] = renderCdnHcDelayService();
    files[`${SYSTEMD}/cdn-hc-delay-xray.service`] = renderCdnHcDelayXrayService();
  }
  if (cf.quotaGuardEnabled) {
    files[CDN_QUOTA_GUARD_SCRIPT_PATH] = renderCdnQuotaGuardScript({
      wanInterface: config.exitAddresses.wanInterface ?? "ens3",
      serviceName: cf.serviceName,
      monthlyQuotaGb: cf.monthlyQuotaGb,
      port: cf.quotaGuardPort,
    });
    files[`${SYSTEMD}/cdn-quota-guard.service`] = renderCdnQuotaGuardService();
    files[`${SYSTEMD}/cdn-quota-guard.timer`] = renderCdnQuotaGuardTimer(cf.quotaGuardInterval);
  }
  files["/usr/local/sbin/vpn-cdn-probe.sh"] = renderCdnProbeScript(cf, secrets);
}
