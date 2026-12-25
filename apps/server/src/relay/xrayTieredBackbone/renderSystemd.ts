import { RELAY_ETC_DIR } from "../defaults";
import {
  WATCHDOG_SCRIPT_PATH,
  XRAY_BACKBONE_ACTIVE_ROUTING_PATH,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
  XRAY_BACKBONE_UDP_BRIDGE_PATH,
  XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH,
  XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT,
} from "./constants";

const SYSTEMD = "/etc/systemd/system";

function unitAfterNetwork(desc: string, body: string): string {
  return `[Unit]
Description=${desc}
After=network-online.target
Wants=network-online.target

${body.trim()}
`;
}

export function renderXrayTieredExitSystemdUnits(): Record<string, string> {
  return {
    [`${SYSTEMD}/${XRAY_BACKBONE_EXIT_SYSTEMD_UNIT}`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone (exit)",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${XRAY_BACKBONE_CONFIG_PATH}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT}`]: unitAfterNetwork(
      "vpn-manager sing-box backbone UDP exit (tiers 3/4)",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/sing-box run -c ${XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
  };
}

export function renderXrayTieredSystemdUnits(): Record<string, string> {
  return {
    [`${SYSTEMD}/vpn-backbone.service`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${XRAY_BACKBONE_CONFIG_PATH} -c ${XRAY_BACKBONE_ACTIVE_ROUTING_PATH}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/vpn-backbone-udp-bridge.service`]: unitAfterNetwork(
      "vpn-manager sing-box UDP bridge for backbone tiers 3/4",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/sing-box run -c ${XRAY_BACKBONE_UDP_BRIDGE_PATH}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/vpn-backbone-watchdog.service`]: unitAfterNetwork(
      "vpn-manager passive backbone tier watchdog",
      `[Service]
Type=simple
ExecStart=/usr/bin/python3 ${WATCHDOG_SCRIPT_PATH}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/vpn-fast.service`]: unitAfterNetwork(
      "vpn-manager entry/exit sing-box fast path",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/sing-box run -c ${RELAY_ETC_DIR}/fast.json
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
  };
}