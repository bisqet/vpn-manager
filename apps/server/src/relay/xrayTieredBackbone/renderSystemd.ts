import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import { WATCHDOG_SCRIPT_PATH } from "./constants";

const SYSTEMD = "/etc/systemd/system";

function unitAfterNetwork(desc: string, body: string): string {
  return `[Unit]
Description=${desc}
After=network-online.target
Wants=network-online.target

${body.trim()}
`;
}

function watchdogEnvironment(layout: ReturnType<typeof backboneLayout>): string {
  const tierProbeBase = layout.tierProbePorts[1];
  return `Environment=ETC_DIR=${layout.entryEtc}
Environment=VPN_BACKBONE_ETC=${layout.entryEtc}
Environment=STATE_DIR=${layout.stateDir}
Environment=VPN_BACKBONE_STATE_DIR=${layout.stateDir}
Environment=XRAY_API_SERVER=${layout.xrayApiServer}
Environment=BACKBONE_ACTIVE_PROBE_PORT=${layout.activeProbePort}
Environment=BACKBONE_TIER_PROBE_BASE=${tierProbeBase}
Environment=BACKBONE_UNIT=${layout.backboneUnit}
`;
}

export function renderXrayTieredExitSystemdUnits(ctx: RelayRenderContext): Record<string, string> {
  const layout = backboneLayout(ctx);
  return {
    [`${SYSTEMD}/${layout.xrayExitUnit}`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone (exit)",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${layout.xrayExitConfigPath}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${layout.backboneUdpExitUnit}`]: unitAfterNetwork(
      "vpn-manager sing-box backbone UDP exit (tiers 3/4)",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/sing-box run -c ${layout.udpExitPath}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
  };
}

export function renderXrayTieredSystemdUnits(ctx: RelayRenderContext): Record<string, string> {
  const layout = backboneLayout(ctx);
  return {
    [`${SYSTEMD}/${layout.backboneUnit}`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/xray run -c ${layout.xrayConfigPath} -c ${layout.xrayActiveRoutingPath}
Restart=on-failure
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${layout.backboneUdpBridgeUnit}`]: unitAfterNetwork(
      "vpn-manager sing-box UDP bridge for backbone tiers 3/4",
      `[Service]
Type=simple
ExecStart=/usr/local/bin/sing-box run -c ${layout.udpBridgePath}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
`,
    ),
    [`${SYSTEMD}/${layout.backboneWatchdogUnit}`]: unitAfterNetwork(
      "vpn-manager passive backbone tier watchdog",
      `[Service]
Type=simple
${watchdogEnvironment(layout)}ExecStart=/usr/bin/python3 ${WATCHDOG_SCRIPT_PATH}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
`,
    ),
  };
}