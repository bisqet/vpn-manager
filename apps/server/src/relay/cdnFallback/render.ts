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
import { cdnProbeScriptPath, cdnQuotaGuardScriptPath, cdnQuotaGuardUnitBase } from "./hostPaths";
import { cdnStopMarkerPath } from "../relayPairStopShared";
import { isTieredIsolatedPair } from "../isolatedRelay";
import { relayXrayBinFor } from "../relayXrayBinary";
import { renderFrontAwareHttpsListenLines } from "../sni443/panelListen";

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

export type CdnNginxRoute = {
  path: string;
  upstream: string;
  originLockdown: "prep" | "enforced";
};

function nginxVarSuffix(domain: string): string {
  const slug = domain.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 32);
  return slug || "cdn";
}

function renderProxyLocationBlock(path: string, upstream: string, edgeVar: string, lockdown: "prep" | "enforced"): string {
  const pathEsc = path.replace(/'/g, "\\'");
  const prefix = path.endsWith("/") ? path.slice(0, -1) : path;
  const guard =
    lockdown === "enforced"
      ? `
    if ($${edgeVar} = 0) { return 404; }`
      : "";
  return `
  location ^~ ${pathEsc}/ {${guard}
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    client_max_body_size 0;
    proxy_pass ${upstream};
  }
  location = ${pathEsc} {${guard}
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    client_max_body_size 0;
    proxy_pass ${upstream};
  }`;
}

export function renderCdnNginxOriginForRoutes(
  domain: string,
  token: string,
  routes: CdnNginxRoute[],
  sni443Front?: { enabled: boolean; backendPort: number },
): string {
  const suffix = nginxVarSuffix(domain);
  const edgeVar = `edge_ok_${suffix}`;
  const tokenEsc = token.replace(/'/g, "\\'");
  const prepRoutes = routes.filter((r) => r.originLockdown === "prep");
  const httpBlocks = prepRoutes
    .map((r) => renderProxyLocationBlock(r.path, r.upstream, edgeVar, "prep"))
    .join("");
  const httpsLocations = routes.map((r) => renderProxyLocationBlock(r.path, r.upstream, edgeVar, r.originLockdown)).join("");

  return `# vpn-manager CDN origin (${domain})
map $http_x_edge_token $${edgeVar} {
  default 0;
  ${tokenEsc} 1;
}

server {
  listen 80;
  listen [::]:80;
  server_name ${domain};
  access_log off;
${httpBlocks}
  location /.well-known/acme-challenge/ {
    root /var/www/certbot;
  }
  location / { return 404; }
}

server {
  ${sni443Front?.enabled
    ? renderFrontAwareHttpsListenLines({
        frontEnabled: true,
        backendPort: sni443Front.backendPort,
      })
    : "listen 443 ssl http2;\n  listen [::]:443 ssl http2;"}
  server_name ${domain};
  access_log off;
  server_tokens off;
  large_client_header_buffers 8 16k;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;

  location = / {
    default_type text/html;
    return 200 '<!DOCTYPE html><html><body>OK</body></html>';
  }
${httpsLocations}

  location / { return 404; }
}
`;
}

export function renderCdnNginxOrigin(
  cf: CdnFallbackEndpoint,
  secrets: RelayPairSecrets,
  sni443Front?: { enabled: boolean; backendPort: number },
): string {
  const domain = cf.deliveryDomain!;
  const token = secrets.cdnEdgeTokenHex ?? "";
  const upstream = `http://${cf.xrayCdnListenHost}:${cf.xrayCdnListenPort}`;
  return renderCdnNginxOriginForRoutes(
    domain,
    token,
    [
    {
      path: cf.xhttpPath,
      upstream,
      originLockdown: cf.originLockdown,
    },
    ],
    sni443Front,
  );
}

function renderXrayCdnService(configPath = XRAY_CDN_CONFIG_PATH, xrayBin = "/usr/local/bin/xray"): string {
  return `[Unit]
Description=xray CDN origin (VLESS XHTTP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${xrayBin} run -c ${configPath}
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
  stateFile?: string;
  nftTable?: string;
}): string {
  const iface = opts.wanInterface.replace(/[^a-zA-Z0-9_.-]/g, "") || "ens3";
  const svc = `${opts.serviceName}.service`;
  const limitBytes = Math.round(opts.monthlyQuotaGb * 1_000_000_000);
  const port = Math.trunc(opts.port);
  const stateFile = opts.stateFile ?? "/var/lib/cdn-quota-guard/state.json";
  const nftTable = (opts.nftTable ?? "cdnquota").replace(/[^a-zA-Z0-9_]/g, "_") || "cdnquota";
  const stopMarker = cdnStopMarkerPath(opts.serviceName);
  return `#!/usr/bin/env python3
"""vpn-manager CDN monthly traffic quota guard (nftables counters)."""
import datetime
import json
import os
import subprocess

STATE = "${stateFile}"
IFACE = "${iface}"
SVC = "${svc}"
STOP_MARKER = "${stopMarker}"
PORT = ${port}
NFT_TABLE = "inet ${nftTable}"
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
    if sh("nft", "list", "table", NFT_TABLE).returncode == 0:
        return
    rules = f"""table {NFT_TABLE} {{
  counter cdn_tx {{}}
  counter cdn_rx {{}}
  chain acct_out {{ type filter hook output priority -150; policy accept; oifname "{IFACE}" tcp sport {PORT} counter name "cdn_tx"; }}
  chain acct_in {{ type filter hook input priority -150; policy accept; iifname "{IFACE}" tcp dport {PORT} counter name "cdn_rx"; }}
}}"""
    subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True)
    log(f"created table {NFT_TABLE}")

def read_reset():
    out = sh("nft", "-j", "reset", "counters", "table", NFT_TABLE, check=True).stdout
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
            if not os.path.exists(STOP_MARKER):
                sh("systemctl", "enable", "--now", SVC)
                log(f"QUOTA: new month, {SVC} re-enabled and started")
            else:
                log(f"QUOTA: new month but {SVC} is chain-stopped (marker present); skip re-enable")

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

export function renderCdnQuotaGuardService(scriptPath = CDN_QUOTA_GUARD_SCRIPT_PATH): string {
  return `[Unit]
Description=CDN (xray-cdn) monthly traffic quota guard
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 ${scriptPath}
`;
}

export function renderCdnQuotaGuardTimer(interval = "1h", serviceUnit = "cdn-quota-guard.service"): string {
  return `[Unit]
Description=Run cdn-quota-guard periodically

[Timer]
Unit=${serviceUnit}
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

function renderCdnHcDelayXrayService(xrayBin = "/usr/local/bin/xray"): string {
  return `[Unit]
Description=xray CDN healthcheck delay routing
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${xrayBin} run -c ${CDN_HC_DELAY_CONFIG_PATH}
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
  if (!secrets.cdnEdgeTokenHex?.trim()) {
    throw new Error("cdn fallback: missing edge token (enable via API to generate)");
  }
  if (cf.vlessencEnabled) {
    const dec = secrets.cdnVlessencServerDecryption?.trim() ?? "";
    const enc = secrets.cdnVlessencClientEncryption?.trim() ?? "";
    if (!dec || !enc) {
      throw new Error("cdn fallback: missing vlessenc secrets (enable via API to generate)");
    }
  }
  const xrayConfigPath = xrayCdnConfigPath(cf.serviceName);
  const xrayBin = isTieredIsolatedPair(config) ? relayXrayBinFor(config) : "/usr/local/bin/xray";
  const nginxConfPath = `/etc/nginx/conf.d/${cf.nginxConfName}`;
  if (!cf.skipXrayService) {
    files[xrayConfigPath] = renderXrayCdnJson(cf, secrets, subscribers, { config });
    files[`${SYSTEMD}/${cf.serviceName}.service`] = renderXrayCdnService(xrayConfigPath, xrayBin);
  }
  if (cf.hcDelayEnabled && cf.scopedHostFiles !== true) {
    files[CDN_HC_DELAY_CONFIG_PATH] = renderCdnHcDelayJson(cf);
    files[CDN_HC_DELAY_SCRIPT_PATH] = renderCdnHcDelayPython(cf);
    files[`${SYSTEMD}/cdn-hc-delay.service`] = renderCdnHcDelayService();
    files[`${SYSTEMD}/cdn-hc-delay-xray.service`] = renderCdnHcDelayXrayService(xrayBin);
  }
  const probePath = cdnProbeScriptPath(cf.serviceName, cf);
  files[probePath] = renderCdnProbeScript(cf, secrets);
  if (cf.quotaGuardEnabled) {
    const quotaScriptPath = cdnQuotaGuardScriptPath(cf.serviceName, cf);
    const scoped = cf.scopedHostFiles === true;
    files[quotaScriptPath] = renderCdnQuotaGuardScript({
      wanInterface: scoped ? "lo" : (config.exitAddresses.wanInterface ?? "ens3"),
      serviceName: cf.serviceName,
      monthlyQuotaGb: cf.monthlyQuotaGb,
      port: scoped ? cf.xrayCdnListenPort : cf.quotaGuardPort,
      stateFile: scoped
        ? `/var/lib/cdn-quota-guard/state-${cf.serviceName}.json`
        : "/var/lib/cdn-quota-guard/state.json",
      nftTable: scoped
        ? `cdnquota_${cf.serviceName.replace(/[^a-zA-Z0-9_]/g, "_")}`
        : "cdnquota",
    });
    const quotaUnit = cdnQuotaGuardUnitBase(cf.serviceName, cf);
    files[`${SYSTEMD}/${quotaUnit}.service`] = renderCdnQuotaGuardService(quotaScriptPath);
    files[`${SYSTEMD}/${quotaUnit}.timer`] = renderCdnQuotaGuardTimer(
      cf.quotaGuardInterval,
      `${quotaUnit}.service`,
    );
  }
}
