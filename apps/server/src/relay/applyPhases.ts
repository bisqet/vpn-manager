import { RELAY_ETC_DIR } from "./defaults";

export type RelayApplyPhase = {
  id: string;
  title: string;
  /** Shell fragment; writes files from heredocs populated by caller */
  script: string;
};

export function buildEntryRelayApplyPhases(opts: { backupStamp: string }): RelayApplyPhase[] {
  const stamp = opts.backupStamp;
  return [
    {
      id: "backup",
      title: "Backup existing relay configs",
      script: `set -euo pipefail
mkdir -p /var/backups/vpn-manager-relay/${stamp}
for f in ${RELAY_ETC_DIR} /usr/local/sbin/vpn-relay-fw.sh /usr/local/sbin/vpn-fast-check.sh; do
  [ -e "$f" ] && cp -a "$f" /var/backups/vpn-manager-relay/${stamp}/ || true
done
`,
    },
    {
      id: "install_bins",
      title: "Ensure rathole and sing-box are installed",
      script: `set -euo pipefail
command -v rathole >/dev/null || { echo "Install rathole to /usr/local/bin/rathole first"; exit 1; }
command -v sing-box >/dev/null || { echo "Install sing-box to /usr/local/bin/sing-box first"; exit 1; }
mkdir -p ${RELAY_ETC_DIR}
`,
    },
    {
      id: "deploy_configs",
      title: "Deploy rendered configs (injected by vpn-manager)",
      script: `set -euo pipefail
# Files are written via separate SFTP/heredoc steps before this phase
test -f ${RELAY_ETC_DIR}/rathole-server.toml
test -f ${RELAY_ETC_DIR}/fast.json
`,
    },
    {
      id: "firewall",
      title: "Entry backbone firewall",
      script: `set -euo pipefail
chmod +x /usr/local/sbin/vpn-relay-fw.sh
/usr/local/sbin/vpn-relay-fw.sh
`,
    },
    {
      id: "systemd",
      title: "Enable vpn-relay and vpn-fast units",
      script: `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh entry
else
  systemctl daemon-reload
  systemctl enable --now vpn-relay.service vpn-fast.service vpn-relay-fw.service 2>/dev/null || true
  systemctl restart vpn-relay.service vpn-fast.service
fi
`,
    },
  ];
}

export function buildExitRelayApplyPhases(opts: { backupStamp: string }): RelayApplyPhase[] {
  const stamp = opts.backupStamp;
  return [
    {
      id: "backup",
      title: "Backup exit relay configs",
      script: `set -euo pipefail
mkdir -p /var/backups/vpn-manager-relay/${stamp}
for f in ${RELAY_ETC_DIR} /usr/local/sbin/vpn-backbone-watch.sh /usr/local/sbin/vpn-fast-nat.sh; do
  [ -e "$f" ] && cp -a "$f" /var/backups/vpn-manager-relay/${stamp}/ || true
done
`,
    },
    {
      id: "install_bins",
      title: "Ensure rathole and sing-box",
      script: `set -euo pipefail
command -v rathole >/dev/null
command -v sing-box >/dev/null
mkdir -p ${RELAY_ETC_DIR}
`,
    },
    {
      id: "install_sidecars",
      title: "Install hysteria2, caddy, pull AWG image",
      script: `set -euo pipefail
if [ -f /docker/e2e-mode ]; then
  command -v hysteria >/dev/null
  command -v xray >/dev/null || true
  mkdir -p /opt/vpn-manager/test-tuic /opt/vpn-manager/test-hy2
else
  chmod +x /usr/local/sbin/vpn-relay-install-sidecars.sh
  /usr/local/sbin/vpn-relay-install-sidecars.sh
fi
chmod +x /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
`,
    },
    {
      id: "deploy_configs",
      title: "Deploy exit configs + activate v6 or v4",
      script: `set -euo pipefail
cur=v6
if [ -f /docker/e2e-mode ]; then cur=v4; fi
if [ -f ${RELAY_ETC_DIR}/backbone.active ]; then cur=$(cat ${RELAY_ETC_DIR}/backbone.active); fi
if [ -f /docker/e2e-mode ]; then cur=v4; fi
if [ "$cur" != v4 ] && [ "$cur" != v6 ]; then cur=v6; fi
if [ -f /docker/e2e-mode ]; then cur=v4; fi
cp -f ${RELAY_ETC_DIR}/rathole-client.$cur.toml ${RELAY_ETC_DIR}/rathole-client.toml
cp -f ${RELAY_ETC_DIR}/fast.$cur.json ${RELAY_ETC_DIR}/fast.json
echo "$cur" > ${RELAY_ETC_DIR}/backbone.active
`,
    },
    {
      id: "systemd",
      title: "Enable exit relay stack",
      script: `set -euo pipefail
chmod +x /usr/local/sbin/vpn-fast-nat.sh /usr/local/sbin/vpn-backbone-watch.sh
if [ -f /docker/e2e-mode ]; then
  /docker/e2e-relay-activate.sh exit
  bash /docker/backbone-watch-docker.sh &
else
  systemctl daemon-reload
  systemctl enable --now vpn-relay.service vpn-fast.service vpn-backbone-watch.service \\
    test-hy2.service test-hy2-b.service test-tuic.service test-selfsteal-caddy.service vpn-ruexit-fw.service 2>/dev/null || true
  systemctl restart vpn-relay.service vpn-fast.service vpn-backbone-watch.service
  systemctl restart test-hy2.service test-hy2-b.service test-tuic.service test-selfsteal-caddy.service 2>/dev/null || true
fi
`,
    },
    {
      id: "publish_subs",
      title: "Build exit subscription bundle tarball",
      script: `set -euo pipefail
if [ -x /usr/local/bin/vpn-subs-build-exit ]; then
  /usr/local/bin/vpn-subs-build-exit
fi
`,
    },
  ];
}

export function buildRelayTeardownScript(side: "entry" | "exit"): string {
  const units =
    side === "entry"
      ? "vpn-relay.service vpn-fast.service vpn-relay-fw.service"
      : "vpn-relay.service vpn-fast.service vpn-backbone-watch.service vpn-ruexit-fw.service";
  return `set -euo pipefail
systemctl stop ${units} 2>/dev/null || true
systemctl disable ${units} 2>/dev/null || true
# Does not remove unrelated nginx/docker/3x-ui services
`;
}