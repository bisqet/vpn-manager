import { renderGeoRefreshScript, renderGeoRefreshServiceUnit, renderGeoRefreshTimerUnit } from "./geoListRefresh";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import {
  renderExitSubsBuildScript,
  renderExitSubsHttpServerPy,
  renderExitSubsPromoteScript,
} from "./relaySubsExitSync";
import { renderSubscriptionServerPy } from "./subscriptionServerPy";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

const SYSTEMD = "/etc/systemd/system";

export function renderEntryProvisionExtras(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Record<string, string> {
  const httpsPort = config.reserved?.subscriptionHttpsPort ?? 8443;
  const ip = config.entryAddresses.ipv4;
  return {
    "/etc/nginx/conf.d/vpn-manager-subs.conf": `# vpn-manager only — does not modify :80/:443 sites
server {
  listen ${httpsPort} ssl http2;
  listen [::]:${httpsPort} ssl http2;
  server_name _;
  ssl_certificate /etc/letsencrypt/live/${ip}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${ip}/privkey.pem;
  location /sub/ {
    limit_except GET HEAD { deny all; }
    proxy_pass http://127.0.0.1:8790;
    proxy_set_header Host $host;
  }
  location / { return 404; }
}
`,
    "/usr/local/lib/vpn-subs/server.py": renderSubscriptionServerPy(),
    "/usr/local/bin/vpn-subs-sync": `#!/bin/bash
set -euo pipefail
KEY='${secrets.subscriptionSyncKey}'
if [ -f /docker/e2e-mode ]; then
  BUNDLE_HOST='${config.exitAddresses.ipv4}'
else
  BUNDLE_HOST=127.0.0.1
fi
curl -fsSL "http://\${BUNDLE_HOST}:8445/$KEY/bundle.tar.gz" | tar -xzf - -C /var/lib/vpn-subs/incoming
/usr/local/bin/vpn-subs-promote
`,
    "/usr/local/bin/vpn-subs-promote": renderExitSubsPromoteScript(),
    "/usr/local/sbin/vpn-geo-refresh-entry.sh": renderGeoRefreshScript("entry"),
    [`${SYSTEMD}/vpn-subs-http.service`]: `[Service]
ExecStart=/usr/bin/python3 /usr/local/lib/vpn-subs/server.py
Restart=always
[Install]
WantedBy=multi-user.target
`,
    [`${SYSTEMD}/vpn-subs-sync.timer`]: `[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
`,
    [`${SYSTEMD}/vpn-subs-sync.service`]: `[Service]
Type=oneshot
ExecStart=/usr/local/bin/vpn-subs-sync
`,
    [`${SYSTEMD}/vpn-geo-refresh-entry.timer`]: renderGeoRefreshTimerUnit(),
    [`${SYSTEMD}/vpn-geo-refresh-entry.service`]: renderGeoRefreshServiceUnit("entry"),
  };
}

export function renderExitProvisionExtras(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Record<string, string> {
  const tls = config.exitAddresses.tlsName ?? "example.com";
  const obfs = secrets.hy2ObfsPassword ?? "change-me-obfs";
  const obfsB = secrets.hy2ObfsPasswordB ?? "change-me-obfs-b";
  const hy2 = (port: number, ob: string) => `listen: :${port}
obfs:
  type: salamander
  salamander:
    password: ${ob}
auth:
  type: userpass
  userpass:
    placeholder: changeme
outbounds:
  - name: ruexit
    type: socks5
    socks5:
      addr: 127.0.0.1:10881
  - name: direct
    type: direct
acl:
  inline:
    - ruexit(suffix:ru)
    - ruexit(geoip:ru)
    - direct(all)
`;
  return {
    "/opt/vpn-manager/test-hy2/config.yaml": hy2(443, obfs),
    "/opt/vpn-manager/test-hy2-b/config.yaml": hy2(16443, obfsB),
    "/opt/vpn-manager/test-tuic/config.json": JSON.stringify(
      {
        inbounds: [
          {
            type: "tuic",
            listen: "::",
            listen_port: 15831,
            tls: { enabled: true, server_name: tls },
          },
        ],
        route: { final: "direct" },
      },
      null,
      2,
    ),
    "/opt/vpn-manager/test-selfsteal/Caddyfile": `${tls} {
  tls internal
  https_port 8444
  respond "ok" 200
}
`,
    "/usr/local/sbin/vpn-geo-refresh-exit.sh": renderGeoRefreshScript("exit"),
    "/etc/vpn-relay/ruexit-awg.nft": `table ip ruexit_awg {
  set ru4 { type ipv4_addr; flags interval; elements { 77.75.153.0/24 } }
  chain prerouting {
    type nat hook prerouting priority -110; policy accept;
    iifname "awg0" ip daddr @ru4 meta l4proto tcp redirect to :10882
  }
}
`,
    "/usr/local/sbin/vpn-ruexit-fw.sh": `#!/bin/bash
set -euo pipefail
iptables -C INPUT -p tcp --dport 10882 ! -i awg0 -j DROP 2>/dev/null || iptables -A INPUT -p tcp --dport 10882 ! -i awg0 -j DROP
nft -f /etc/vpn-relay/ruexit-awg.nft 2>/dev/null || true
`,
    [`${SYSTEMD}/test-hy2.service`]: `[Service]
ExecStart=/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml
`,
    [`${SYSTEMD}/test-hy2-b.service`]: `[Service]
ExecStart=/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2-b/config.yaml
`,
    [`${SYSTEMD}/test-tuic.service`]: `[Service]
ExecStart=/usr/local/bin/sing-box run -c /opt/vpn-manager/test-tuic/config.json
`,
    [`${SYSTEMD}/test-selfsteal-caddy.service`]: `[Service]
ExecStart=/usr/bin/caddy run --config /opt/vpn-manager/test-selfsteal/Caddyfile
`,
    [`${SYSTEMD}/vpn-ruexit-fw.service`]: `[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/vpn-ruexit-fw.sh
`,
    [`${SYSTEMD}/vpn-geo-refresh-exit.timer`]: renderGeoRefreshTimerUnit(),
    [`${SYSTEMD}/vpn-geo-refresh-exit.service`]: renderGeoRefreshServiceUnit("exit"),
    "/usr/local/sbin/vpn-relay-install-sidecars.sh": renderExitSidecarInstallScript(),
    "/usr/local/bin/vpn-subs-build-exit": renderExitSubsBuildScript(),
    "/usr/local/lib/vpn-subs/exit-bundle-http.py": renderExitSubsHttpServerPy(secrets.subscriptionSyncKey),
    "/root/vpn-subs/subs-users.json": JSON.stringify({ users: [] }, null, 2),
  };
}