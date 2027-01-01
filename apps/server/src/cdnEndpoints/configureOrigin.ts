import {
  appendCdnFallbackExitFiles,
  renderXrayCdnJson,
  xrayCdnConfigPath,
} from "../relay/cdnFallback/render";
import { RELAY_XRAY_BIN, renderPinnedXrayInstallBlock } from "../relay/relayXrayBinary";
import type { RelayPairConfig, RelayPairSecrets } from "../relay/types";
import { endpointSecretsForRelay } from "./db";
import type { CdnEndpointRow } from "./schema";
import { planCdnEndpointNginxApply, renderCdnEndpointNginxApplyScript } from "./nginxApply";
import { rowToCdnFallbackShape } from "./schema";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type ConfigureOriginStep = { id: string; ok: boolean; detail?: string };

export type ConfigureOriginResult = {
  ok: boolean;
  steps: ConfigureOriginStep[];
  error?: string;
  manualFallbackNginx?: string;
};

export function buildConfigureOriginScript(
  row: CdnEndpointRow,
  secrets: RelayPairSecrets,
  exitAddresses: RelayPairConfig["exitAddresses"],
  sni443Front?: { enabled: boolean; backendPort: number },
): string {
  const cf = rowToCdnFallbackShape(row);
  const config: RelayPairConfig = {
    name: `cdn-e${row.id}`,
    entryAddresses: { ipv4: "127.0.0.1" },
    exitAddresses,
    cdnFallback: cf,
  };
  const files: Record<string, string> = {};
  appendCdnFallbackExitFiles(files, config, secrets, []);
  const xrayPath = xrayCdnConfigPath(row.service_name);
  const xrayJson = renderXrayCdnJson(cf, secrets, [], { config });
  const systemdUnit = `[Unit]
Description=xray CDN endpoint ${row.service_name} (VLESS XHTTP)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${RELAY_XRAY_BIN} run -c ${xrayPath}
Restart=always
RestartSec=3
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
  const nginxPlan = planCdnEndpointNginxApply(
    row.id,
    row.nginx_conf_name,
    cf,
    secrets,
    sni443Front,
  );
  const nginxScript = renderCdnEndpointNginxApplyScript(nginxPlan);
  const quotaFiles = Object.entries(files).filter(([k]) => k.includes("cdn-quota"));
  const quotaWrites = quotaFiles
    .map(([path, content]) => {
      const pathQ = shellQuote(path);
      return `install -d "$(dirname ${pathQ})"
cat > ${pathQ} <<'VPN_MANAGER_CDN_FILE_EOF'
${content}
VPN_MANAGER_CDN_FILE_EOF`;
    })
    .join("\n");

  const pinnedInstall = renderPinnedXrayInstallBlock();
  const xrayPathQ = shellQuote(xrayPath);

  return `set -euo pipefail
arch=$(uname -m)
missing_apt=""
command -v curl >/dev/null 2>&1 || missing_apt="$missing_apt curl"
command -v unzip >/dev/null 2>&1 || missing_apt="$missing_apt unzip"
if [ -n "$missing_apt" ] && command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates $missing_apt
fi
${pinnedInstall}
install -d -m 755 /etc/vpn-relay
install -d -m 755 /etc/systemd/system
install -d -m 755 /usr/local/lib/cdn-quota-guard

cat > ${xrayPathQ} <<'VPN_MANAGER_XRAY_CDN_EOF'
${xrayJson}
VPN_MANAGER_XRAY_CDN_EOF

if ! out=$("${RELAY_XRAY_BIN}" run -test -c ${xrayPathQ} 2>&1); then
  echo "invalid CDN xray config ${xrayPath}:" >&2
  printf '%s\\n' "$out" | tail -n 12 >&2
  exit 1
fi

cat > ${shellQuote(`/etc/systemd/system/${row.service_name}.service`)} <<'VPN_MANAGER_SYSTEMD_EOF'
${systemdUnit}
VPN_MANAGER_SYSTEMD_EOF

systemctl daemon-reload
systemctl enable ${shellQuote(`${row.service_name}.service`)}
systemctl restart ${shellQuote(`${row.service_name}.service`)}

${quotaWrites}

${nginxScript}
`;
}

export function configureOriginLocalPlan(
  row: CdnEndpointRow,
  exitIpv4: string,
  sni443Front?: { enabled: boolean; backendPort: number },
): {
  secrets: RelayPairSecrets;
  manualNginx: string;
  script: string;
} {
  const secrets = endpointSecretsForRelay(row);
  const exitAddresses = { ipv4: exitIpv4, wanInterface: "ens3" as const, tlsName: row.delivery_domain };
  const cf = rowToCdnFallbackShape(row);
  const manualNginx = planCdnEndpointNginxApply(
    row.id,
    row.nginx_conf_name,
    cf,
    secrets,
    sni443Front,
  ).snippetContent;
  return {
    secrets,
    manualNginx,
    script: buildConfigureOriginScript(row, secrets, exitAddresses, sni443Front),
  };
}