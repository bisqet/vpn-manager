import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import { WATCHDOG_SCRIPT_PATH, WATCHDOG_TIER5_GRACE_SEC } from "./constants";

const SYSTEMD = "/etc/systemd/system";

function unitAfterNetwork(desc: string, body: string): string {
  return `[Unit]
Description=${desc}
After=network-online.target
Wants=network-online.target

${body.trim()}
`;
}

function watchdogEnvironment(
  layout: ReturnType<typeof backboneLayout>,
  ctx: RelayRenderContext,
  opts?: { xrayBin?: string; pinnedXray?: boolean },
): string {
  const tierProbeBase = layout.tierProbePorts[1] ?? 18082;
  const probeEntries = Object.entries(layout.tierProbePorts).sort(
    ([a], [b]) => Number(a) - Number(b),
  );
  let customProbeEnv = "";
  if (probeEntries.length > 0) {
    let nonContiguous = false;
    for (const [n, port] of probeEntries) {
      if (port !== tierProbeBase + Number(n) - 1) {
        nonContiguous = true;
        break;
      }
    }
    if (nonContiguous && ctx.pairNs) {
      customProbeEnv = `Environment=BACKBONE_TIER_PROBE_PORTS=${probeEntries
        .map(([n, port]) => `${n}=${port}`)
        .join(",")}
`;
    }
  }
  return `Environment=ETC_DIR=${layout.entryEtc}
Environment=VPN_BACKBONE_ETC=${layout.entryEtc}
Environment=STATE_DIR=${layout.stateDir}
Environment=VPN_BACKBONE_STATE_DIR=${layout.stateDir}
Environment=XRAY_API_SERVER=${layout.xrayApiServer}
Environment=BACKBONE_ACTIVE_PROBE_PORT=${layout.activeProbePort}
Environment=BACKBONE_TIER_PROBE_BASE=${tierProbeBase}
${customProbeEnv}Environment=BACKBONE_UNIT=${layout.backboneUnit}
Environment=WATCHDOG_TIER5_GRACE_S=${WATCHDOG_TIER5_GRACE_SEC}
${opts?.pinnedXray && opts.xrayBin ? `Environment=XRAY_BIN=${opts.xrayBin}\n` : ""}`;
}

export function renderXrayTieredExitSystemdUnits(
  ctx: RelayRenderContext,
  xrayBin = "/usr/local/bin/xray",
): Record<string, string> {
  const layout = backboneLayout(ctx);
  return {
    [`${SYSTEMD}/${layout.xrayExitUnit}`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone (exit)",
      `[Service]
Type=simple
ExecStart=${xrayBin} run -c ${layout.xrayExitConfigPath}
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

export function renderXrayTieredSystemdUnits(
  ctx: RelayRenderContext,
  opts?: { xrayBin?: string; pinnedXray?: boolean },
): Record<string, string> {
  const layout = backboneLayout(ctx);
  const xrayBin = opts?.xrayBin ?? "/usr/local/bin/xray";
  return {
    [`${SYSTEMD}/${layout.backboneUnit}`]: unitAfterNetwork(
      "vpn-manager Xray multiplex backbone",
      `[Service]
Type=simple
ExecStart=${xrayBin} run -c ${layout.xrayConfigPath} -c ${layout.xrayActiveRoutingPath}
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
${watchdogEnvironment(layout, ctx, opts)}ExecStart=/usr/bin/python3 ${WATCHDOG_SCRIPT_PATH}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
`,
    ),
  };
}