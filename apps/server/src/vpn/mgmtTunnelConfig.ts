import { freedomLoopbackRedirect } from "../relay/xrayTieredBackbone/renderBackboneXray";
import {
  DEFAULT_MGMT_CDN_ORIGIN_PORT,
  DEFAULT_MGMT_REALITY_PORT,
  DEFAULT_MGMT_REALITY_SNI,
  type EnabledTunnelWithSshPort,
  type MgmtTunnelPanelSettings,
  type ProfileMgmtTunnelRow,
} from "./mgmtTunnelDb";
import { normalizeCdnPath } from "./mgmtTunnelCdnPath";

export { normalizeCdnPath } from "./mgmtTunnelCdnPath";

export const MGMT_PORTAL_CONFIG_PATH = "/etc/vpn-manager-mgmt/portal.json";
export const MGMT_PORTAL_SERVICE_NAME = "vpn-manager-mgmt-portal.service";
export const MGMT_BRIDGE_CONFIG_PATH = "/etc/vpn-manager-mgmt/bridge.json";
export const MGMT_BRIDGE_SERVICE_NAME = "vpn-manager-mgmt-bridge.service";

export const MGMT_BRIDGE_UNINSTALL_COMMAND =
  "sudo systemctl disable --now vpn-manager-mgmt-bridge.service 2>/dev/null || true; sudo rm -rf /etc/systemd/system/vpn-manager-mgmt-bridge.service /etc/vpn-manager-mgmt && sudo systemctl daemon-reload";

/** TCP keepalive for long-lived reverse management tunnel legs (matches tier-5 backbone reverse dial). */
export function mgmtReverseTunnelTcpSockopt(): Record<string, unknown> {
  return {
    tcpKeepAliveIdle: 2,
    tcpKeepAliveInterval: 1,
    tcpUserTimeout: 3000,
    tcpNoDelay: true,
  };
}

export function withMgmtReverseTunnelTcpSockopt(
  streamSettings: Record<string, unknown>,
): Record<string, unknown> {
  const sockopt = {
    ...((streamSettings.sockopt as Record<string, unknown>) ?? {}),
    ...mgmtReverseTunnelTcpSockopt(),
  };
  return { ...streamSettings, sockopt };
}

export type XrayConfigObject = {
  log: { loglevel: string };
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<Record<string, unknown>>;
  routing: {
    domainStrategy: string;
    rules: Array<Record<string, unknown>>;
  };
};

/** Xray 26.x VLESS outbound (flat settings) with optional reverse-proxy bridge tag. */
function mgmtVlessDialOutbound(opts: {
  tag: string;
  address: string;
  port: number;
  id: string;
  reverse?: { tag: string };
  streamSettings: Record<string, unknown>;
}): Record<string, unknown> {
  const settings: Record<string, unknown> = {
    address: opts.address,
    port: opts.port,
    id: opts.id,
    encryption: "none",
  };
  if (opts.reverse) {
    settings.reverse = opts.reverse;
  }
  return {
    tag: opts.tag,
    protocol: "vless",
    settings,
    streamSettings: opts.streamSettings,
  };
}

export function renderMgmtPortalXrayConfig(
  tunnels: readonly EnabledTunnelWithSshPort[],
  panel: MgmtTunnelPanelSettings,
): XrayConfigObject {
  const inbounds: Array<Record<string, unknown>> = [];
  const rules: Array<Record<string, unknown>> = [];

  const realityClients: Array<{ id: string; reverse: { tag: string } }> = [];
  const realityTunnels: EnabledTunnelWithSshPort[] = [];

  const cdnGroups = new Map<
    string,
    {
      port: number;
      path: string;
      tag: string;
      clients: Array<{ id: string; reverse: { tag: string } }>;
      tunnels: EnabledTunnelWithSshPort[];
    }
  >();

  for (const t of tunnels) {
    if (t.enabled !== 1 || t.mode === "none") continue;
    const portalTag = `portal-${t.profile_id}`;
    const sshInTag = `ssh-in-${t.profile_id}`;

    inbounds.push({
      tag: sshInTag,
      listen: "127.0.0.1",
      port: t.local_port,
      protocol: "dokodemo-door",
      settings: {
        address: "127.0.0.1",
        port: t.ssh_port || 22,
        network: "tcp",
      },
    });

    rules.push({
      type: "field",
      inboundTag: [sshInTag],
      outboundTag: portalTag,
    });

    if (t.mode === "vless-reality") {
      realityClients.push({ id: t.client_uuid, reverse: { tag: portalTag } });
      realityTunnels.push(t);
    } else if (t.mode === "cdn-ws") {
      const originPort = t.cdn_origin_port ?? panel.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT;
      const cdnPath = normalizeCdnPath(panel.cdnPath ?? t.cdn_path);
      const key = `${originPort}|${cdnPath}`;
      let group = cdnGroups.get(key);
      if (!group) {
        group = {
          port: originPort,
          path: cdnPath,
          tag: `mgmt-cdn-in-${originPort}`,
          clients: [],
          tunnels: [],
        };
        cdnGroups.set(key, group);
      }
      group.clients.push({ id: t.client_uuid, reverse: { tag: portalTag } });
      group.tunnels.push(t);
    }
  }

  if (realityClients.length > 0) {
    const realityPort =
      realityTunnels.find((t) => t.reality_port != null)?.reality_port ??
      panel.realityPort ??
      DEFAULT_MGMT_REALITY_PORT;
    const realitySni =
      realityTunnels.find((t) => t.reality_sni)?.reality_sni ??
      panel.realitySni ??
      DEFAULT_MGMT_REALITY_SNI;

    inbounds.push({
      tag: "mgmt-reality-in",
      listen: "0.0.0.0",
      port: realityPort,
      protocol: "vless",
      settings: {
        clients: realityClients,
        decryption: "none",
      },
      streamSettings: withMgmtReverseTunnelTcpSockopt({
        network: "tcp",
        security: "reality",
        realitySettings: {
          show: false,
          dest: `${realitySni}:443`,
          xver: 0,
          serverNames: [realitySni],
          privateKey: panel.realityPrivateKey,
          shortIds: [panel.realityShortId],
        },
      }),
    });

    for (const t of realityTunnels) {
      rules.push({
        type: "field",
        inboundTag: ["mgmt-reality-in"],
        domain: [`full:${t.reverse_domain}`],
        outboundTag: `portal-${t.profile_id}`,
      });
    }
  }

  for (const group of cdnGroups.values()) {
    inbounds.push({
      tag: group.tag,
      listen: "127.0.0.1",
      port: group.port,
      protocol: "vless",
      settings: {
        clients: group.clients,
        decryption: "none",
      },
      streamSettings: withMgmtReverseTunnelTcpSockopt({
        network: "ws",
        security: "none",
        wsSettings: {
          path: group.path,
        },
      }),
    });

    for (const t of group.tunnels) {
      rules.push({
        type: "field",
        inboundTag: [group.tag],
        domain: [`full:${t.reverse_domain}`],
        outboundTag: `portal-${t.profile_id}`,
      });
    }
  }

  return {
    log: { loglevel: "warning" },
    inbounds,
    outbounds: [{ tag: "blackhole", protocol: "blackhole" }],
    routing: {
      domainStrategy: "AsIs",
      rules,
    },
  };
}

export function renderMgmtBridgeXrayConfig(args: {
  tunnel: ProfileMgmtTunnelRow;
  sshPort: number;
  panel: MgmtTunnelPanelSettings;
}): XrayConfigObject {
  const { tunnel, panel } = args;
  const sshPort = args.sshPort || 22;
  const bridgeTag = `bridge-${tunnel.profile_id}`;

  let tunnelOutbound: Record<string, unknown>;

  if (tunnel.mode === "vless-reality") {
    const panelHost = (tunnel.panel_host || panel.panelHost || "").trim();
    if (!panelHost) {
      throw new Error("Panel host is required for VLESS-Reality reverse tunnel");
    }
    const realityPort = tunnel.reality_port ?? panel.realityPort ?? DEFAULT_MGMT_REALITY_PORT;
    const realitySni = (tunnel.reality_sni || panel.realitySni || DEFAULT_MGMT_REALITY_SNI).trim();

    tunnelOutbound = mgmtVlessDialOutbound({
      tag: "tunnel",
      address: panelHost,
      port: realityPort,
      id: tunnel.client_uuid,
      reverse: { tag: bridgeTag },
      streamSettings: withMgmtReverseTunnelTcpSockopt({
        network: "tcp",
        security: "reality",
        realitySettings: {
          serverName: realitySni,
          fingerprint: "chrome",
          publicKey: panel.realityPublicKey,
          shortId: panel.realityShortId,
          spiderX: "/",
        },
      }),
    });
  } else if (tunnel.mode === "cdn-ws") {
    const cdnDomain = (tunnel.cdn_domain || "").trim();
    if (!cdnDomain) {
      throw new Error("CDN domain is required for CDN reverse tunnel");
    }
    const cdnPath = normalizeCdnPath(tunnel.cdn_path);

    tunnelOutbound = mgmtVlessDialOutbound({
      tag: "tunnel",
      address: cdnDomain,
      port: 443,
      id: tunnel.client_uuid,
      reverse: { tag: bridgeTag },
      streamSettings: withMgmtReverseTunnelTcpSockopt({
        network: "ws",
        security: "tls",
        tlsSettings: {
          serverName: cdnDomain,
          allowInsecure: false,
          fingerprint: "chrome",
        },
        wsSettings: {
          path: cdnPath,
          headers: {
            Host: cdnDomain,
          },
        },
      }),
    });
  } else {
    throw new Error(`Unsupported management tunnel mode: ${tunnel.mode}`);
  }

  return {
    log: { loglevel: "warning" },
    inbounds: [],
    outbounds: [
      tunnelOutbound,
      freedomLoopbackRedirect("local-ssh", "127.0.0.1", sshPort) as Record<string, unknown>,
    ],
    routing: {
      domainStrategy: "AsIs",
      rules: [
        {
          type: "field",
          inboundTag: [bridgeTag],
          domain: [`full:${tunnel.reverse_domain}`],
          outboundTag: "tunnel",
        },
        {
          type: "field",
          inboundTag: [bridgeTag],
          outboundTag: "local-ssh",
        },
      ],
    },
  };
}

export function renderMgmtPortalSystemdUnit(xrayBin = "/usr/local/bin/xray"): string {
  return `[Unit]
Description=vpn-manager Reverse SSH Management Portal (Xray)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${xrayBin} run -c ${MGMT_PORTAL_CONFIG_PATH}
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`;
}

export function renderMgmtBridgeSystemdUnit(xrayBin = "/usr/local/bin/xray"): string {
  return `[Unit]
Description=vpn-manager Reverse SSH Management Bridge (Xray)
After=network-online.target ssh.service sshd.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${xrayBin} run -c ${MGMT_BRIDGE_CONFIG_PATH}
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`;
}

export function renderCdnNginxLocationSnippet(args: {
  cdnPath?: string | null;
  originPort?: number | null;
}): string {
  const path = normalizeCdnPath(args.cdnPath);
  const port = args.originPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT;
  return `location ${path} {
    proxy_pass http://127.0.0.1:${port};
    proxy_http_version 1.1;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
}`;
}

export function renderMgmtBridgeBootstrapScript(args: {
  tunnel: ProfileMgmtTunnelRow;
  sshPort: number;
  panel: MgmtTunnelPanelSettings;
}): string {
  const bridgeConfig = renderMgmtBridgeXrayConfig(args);
  const bridgeJson = JSON.stringify(bridgeConfig, null, 2);
  const modeLabel = args.tunnel.mode === "vless-reality" ? "VLESS-Reality" : "CDN WebSocket";

  return `#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "[vpn-manager] Please run as root (e.g. curl ... | sudo bash)." >&2
  exit 1
fi

echo "[vpn-manager] Setting up reverse SSH management tunnel (${modeLabel})..."

XRAY_BIN=""
for candidate in /usr/local/bin/xray /usr/bin/xray; do
  if [ -x "$candidate" ]; then
    XRAY_BIN="$candidate"
    break
  fi
done

if [ -z "$XRAY_BIN" ]; then
  echo "[vpn-manager] Installing xray-core..."
  if command -v curl >/dev/null 2>&1; then
    bash -c "$(curl -fsSL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install --without-geodata
  elif command -v wget >/dev/null 2>&1; then
    bash -c "$(wget -qO- https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install --without-geodata
  else
    echo "[vpn-manager] Neither curl nor wget is available." >&2
    exit 1
  fi
  for candidate in /usr/local/bin/xray /usr/bin/xray; do
    if [ -x "$candidate" ]; then
      XRAY_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$XRAY_BIN" ]; then
  echo "[vpn-manager] Failed to locate xray binary after installation." >&2
  exit 1
fi

install -d -m 700 /etc/vpn-manager-mgmt
cat > ${MGMT_BRIDGE_CONFIG_PATH} <<'VPN_MANAGER_BRIDGE_EOF'
${bridgeJson}
VPN_MANAGER_BRIDGE_EOF
chmod 600 ${MGMT_BRIDGE_CONFIG_PATH}

"$XRAY_BIN" run -test -c ${MGMT_BRIDGE_CONFIG_PATH}

cat > /etc/systemd/system/${MGMT_BRIDGE_SERVICE_NAME} <<VPN_MANAGER_UNIT_EOF
[Unit]
Description=vpn-manager Reverse SSH Management Bridge (Xray)
After=network-online.target ssh.service sshd.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=\${XRAY_BIN} run -c ${MGMT_BRIDGE_CONFIG_PATH}
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
VPN_MANAGER_UNIT_EOF

systemctl daemon-reload
systemctl enable --now ${MGMT_BRIDGE_SERVICE_NAME}
systemctl restart ${MGMT_BRIDGE_SERVICE_NAME}

echo "[vpn-manager] Reverse SSH tunnel bridge (${modeLabel}) is active!"
echo "[vpn-manager] Return to vpn-manager and click 'Test connection'."
`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function repointAckPath(repointId: string): string {
  const safeId = repointId.replace(/[^a-zA-Z0-9_-]/g, "") || "repoint";
  return `/etc/vpn-manager-mgmt/repoint-${safeId}.ack`;
}

export function renderWriteRepointAckScript(repointId: string): string {
  const ackFile = repointAckPath(repointId);
  return `set -euo pipefail
install -d -m 700 /etc/vpn-manager-mgmt
printf '1\\n' > ${shellSingleQuote(ackFile)}
chmod 600 ${shellSingleQuote(ackFile)}
echo REPOINT_ACK_OK`;
}

/** Detached job: restart bridge, wait for caller ack proving the tunnel works. */
export function renderMgmtBridgeRepointDetachedJobScript(repointId: string): string {
  const safeId = repointId.replace(/[^a-zA-Z0-9_-]/g, "") || "repoint";
  const statusFile = `/etc/vpn-manager-mgmt/repoint-${safeId}.status`;
  const ackFile = repointAckPath(safeId);
  const backupFile = `/etc/vpn-manager-mgmt/bridge.json.repoint-bak-${safeId}`;
  const jobPath = `/etc/vpn-manager-mgmt/repoint-${safeId}.sh`;
  return `#!/usr/bin/env bash
set -euo pipefail
SERVICE=${MGMT_BRIDGE_SERVICE_NAME}
STATUS_FILE=${shellSingleQuote(statusFile)}
ACK_FILE=${shellSingleQuote(ackFile)}
BACKUP=${shellSingleQuote(backupFile)}
JOB_PATH=${shellSingleQuote(jobPath)}
OLD_PID="\${OLD_PID:-0}"
PANEL_DIAL_HOST="\${PANEL_DIAL_HOST:-}"
PANEL_DIAL_PORT="\${PANEL_DIAL_PORT:-0}"

restore_and_fail() {
  local reason="$1"
  if [ -f "$BACKUP" ]; then
    cp -a "$BACKUP" ${MGMT_BRIDGE_CONFIG_PATH}
    systemctl restart "$SERVICE" 2>/dev/null || true
  fi
  printf 'BRIDGE_REPOINT_FAIL=%s host=%s port=%s\\n' "$reason" "$PANEL_DIAL_HOST" "$PANEL_DIAL_PORT" > "$STATUS_FILE"
  chmod 600 "$STATUS_FILE"
  rm -f "$ACK_FILE" "$BACKUP" "$JOB_PATH"
  exit 1
}

systemctl restart "$SERVICE" || restore_and_fail restart_failed
if ! systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
  systemctl status "$SERVICE" --no-pager -n 8 >&2 || true
  restore_and_fail service_inactive
fi
NEW_PID=$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)
if [ "$OLD_PID" != "0" ] && [ "$NEW_PID" = "$OLD_PID" ]; then
  restore_and_fail pid_unchanged
fi
XRAY_BIN=""
for candidate in /usr/local/bin/xray /usr/bin/xray; do
  if [ -x "$candidate" ]; then XRAY_BIN="$candidate"; break; fi
done
if [ -n "$XRAY_BIN" ] && ! "$XRAY_BIN" run -test -c ${MGMT_BRIDGE_CONFIG_PATH} >/dev/null 2>&1; then
  restore_and_fail xray_test
fi
for _ in $(seq 1 120); do
  if [ -f "$ACK_FILE" ]; then
    printf 'BRIDGE_REPOINT_OK\\n' > "$STATUS_FILE"
    chmod 600 "$STATUS_FILE"
    rm -f "$BACKUP" "$JOB_PATH" "$ACK_FILE"
    exit 0
  fi
  sleep 1
done
restore_and_fail ack_timeout
`;
}

/**
 * Phase 1: validate new config, swap live bridge.json, schedule detached restart (returns immediately).
 */
export function renderMgmtBridgeRepointScheduleScript(args: {
  bridgeConfigJson: string;
  repointId: string;
  panelDialHost: string;
  panelDialPort: number;
}): string {
  const safeId = args.repointId.replace(/[^a-zA-Z0-9_-]/g, "") || "repoint";
  const newCfg = `/etc/vpn-manager-mgmt/bridge.repoint-new-${safeId}.json`;
  const dialHost = args.panelDialHost.replace(/'/g, `'\\''`);
  const dialPort = Math.max(1, Math.min(65535, Math.floor(args.panelDialPort)));
  const backupFile = `/etc/vpn-manager-mgmt/bridge.json.repoint-bak-${safeId}`;
  const jobPath = `/etc/vpn-manager-mgmt/repoint-${safeId}.sh`;
  const statusPath = `/etc/vpn-manager-mgmt/repoint-${safeId}.status`;
  const lockPath = `/etc/vpn-manager-mgmt/repoint-${safeId}.lock`;
  const detachedBody = renderMgmtBridgeRepointDetachedJobScript(safeId);
  return `set -euo pipefail
SERVICE=${MGMT_BRIDGE_SERVICE_NAME}
if ! systemctl cat "$SERVICE" >/dev/null 2>&1; then
  echo BRIDGE_REPOINT_SKIP=not_installed
  exit 0
fi
NEW_CFG=${shellSingleQuote(newCfg)}
BACKUP=${shellSingleQuote(backupFile)}
JOB_PATH=${shellSingleQuote(jobPath)}
STATUS_PATH=${shellSingleQuote(statusPath)}
LOCK_PATH=${shellSingleQuote(lockPath)}
install -d -m 700 /etc/vpn-manager-mgmt
exec 9>"$LOCK_PATH"
FLOCK_WAIT_SEC=30
if ! flock -w "$FLOCK_WAIT_SEC" 9; then
  echo BRIDGE_REPOINT_LOCK_TIMEOUT repoint_id=${safeId} >&2
  exit 2
fi
if [ -f "$STATUS_PATH" ] || [ -f "$JOB_PATH" ]; then
  echo BRIDGE_REPOINT_SCHEDULED repoint_id=${safeId} idempotent=1
  exit 0
fi
OLD_PID=$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)
XRAY_BIN=""
for candidate in /usr/local/bin/xray /usr/bin/xray; do
  if [ -x "$candidate" ]; then XRAY_BIN="$candidate"; break; fi
done
if [ -z "$XRAY_BIN" ]; then
  echo BRIDGE_REPOINT_SKIP=no_xray >&2
  exit 1
fi
RESUME=0
if [ -f "$BACKUP" ]; then
  RESUME=1
fi
if [ "$RESUME" = 0 ]; then
  cat > "$NEW_CFG" <<'VPN_MANAGER_BRIDGE_REPOINT_EOF'
${args.bridgeConfigJson}
VPN_MANAGER_BRIDGE_REPOINT_EOF
  chmod 600 "$NEW_CFG"
  "$XRAY_BIN" run -test -c "$NEW_CFG"
  if [ ! -f "$BACKUP" ]; then
    if [ -f ${MGMT_BRIDGE_CONFIG_PATH} ]; then
      cp -a ${MGMT_BRIDGE_CONFIG_PATH} "$BACKUP"
    fi
  fi
  mv -f "$NEW_CFG" ${MGMT_BRIDGE_CONFIG_PATH}
else
  cat > "$NEW_CFG" <<'VPN_MANAGER_BRIDGE_REPOINT_EOF'
${args.bridgeConfigJson}
VPN_MANAGER_BRIDGE_REPOINT_EOF
  chmod 600 "$NEW_CFG"
  "$XRAY_BIN" run -test -c "$NEW_CFG"
  mv -f "$NEW_CFG" ${MGMT_BRIDGE_CONFIG_PATH}
fi
cat > "$JOB_PATH" <<'VPN_MANAGER_BRIDGE_REPOINT_JOB_EOF'
${detachedBody}
VPN_MANAGER_BRIDGE_REPOINT_JOB_EOF
chmod 700 "$JOB_PATH"
if ! systemd-run --on-active=2s --collect --timer-property=AccuracySec=1s \\
  --setenv=OLD_PID="$OLD_PID" \\
  --setenv=PANEL_DIAL_HOST='${dialHost}' \\
  --setenv=PANEL_DIAL_PORT='${dialPort}' \\
  /bin/bash "$JOB_PATH" </dev/null >/dev/null 2>&1; then
  if [ -f "$BACKUP" ]; then
    cp -a "$BACKUP" ${MGMT_BRIDGE_CONFIG_PATH}
    rm -f "$BACKUP"
  fi
  rm -f "$JOB_PATH"
  exit 1
fi
echo BRIDGE_REPOINT_SCHEDULED repoint_id=${safeId} old_pid=$OLD_PID resume=$RESUME
`;
}

/** Heredoc delimiter for pasteable web-console bootstrap (must not appear inside the script body). */
export const MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER = "VPN_MANAGER_MGMT_INLINE_SCRIPT_EOF";

export function pickMgmtBootstrapInlineHeredocDelimiter(script: string): string {
  const base = MGMT_BOOTSTRAP_INLINE_HEREDOC_DELIMITER;
  if (!script.includes(base)) return base;
  let suffix = 2;
  while (script.includes(`${base}_${suffix}`)) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

/**
 * Wraps the bootstrap shell script for pasting into a provider web console.
 * Runs in a bash subshell so `set -e` / `exit` in the script does not detach the session.
 */
export function renderMgmtBootstrapInlineCommand(script: string): string {
  const delimiter = pickMgmtBootstrapInlineHeredocDelimiter(script);
  const trimmed = script.endsWith("\n") ? script : `${script}\n`;
  return `sudo bash <<'${delimiter}'\n${trimmed}${delimiter}`;
}

export type MgmtTunnelSetupGuideDto = {
  targetServerLabel: string;
  targetServerHost: string;
  targetServerSshPort: number;
  panelPublicHost: string;
  bridgeSystemdUnit: string;
  portalSystemdUnit: string;
  vlessReality: {
    portalTcpPort: number;
    targetSni: string;
  };
  cdn: {
    deliveryDomain: string | null;
    originHost: string;
    originHttpsPort: number;
    webSocketPath: string;
    hostHeader: string | null;
    panelLoopbackOriginPort: number;
  };
};

export function buildMgmtTunnelSetupGuide(args: {
  profile: { label: string; host: string; ssh_port: number };
  panel: MgmtTunnelPanelSettings;
  tunnel: ProfileMgmtTunnelRow | null;
  panelPublicHost: string;
  cdnPath: string;
  cdnOriginPort: number;
}): MgmtTunnelSetupGuideDto {
  const panelPublicHost = args.panelPublicHost.trim();
  const deliveryDomain = args.tunnel?.cdn_domain?.trim() || null;
  const webSocketPath = normalizeCdnPath(args.tunnel?.cdn_path ?? args.cdnPath);

  return {
    targetServerLabel: args.profile.label,
    targetServerHost: args.profile.host,
    targetServerSshPort: args.profile.ssh_port || 22,
    panelPublicHost,
    bridgeSystemdUnit: MGMT_BRIDGE_SERVICE_NAME,
    portalSystemdUnit: MGMT_PORTAL_SERVICE_NAME,
    vlessReality: {
      portalTcpPort:
        args.tunnel?.reality_port ?? args.panel.realityPort ?? DEFAULT_MGMT_REALITY_PORT,
      targetSni: (
        args.tunnel?.reality_sni ||
        args.panel.realitySni ||
        DEFAULT_MGMT_REALITY_SNI
      ).trim(),
    },
    cdn: {
      deliveryDomain,
      originHost: panelPublicHost,
      originHttpsPort: 443,
      webSocketPath,
      hostHeader: deliveryDomain,
      panelLoopbackOriginPort:
        args.tunnel?.cdn_origin_port ?? args.cdnOriginPort ?? DEFAULT_MGMT_CDN_ORIGIN_PORT,
    },
  };
}
