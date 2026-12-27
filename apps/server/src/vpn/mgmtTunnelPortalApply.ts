import type { Database } from "bun:sqlite";
import {
  MGMT_PORTAL_CONFIG_PATH,
  MGMT_PORTAL_SERVICE_NAME,
  renderMgmtPortalSystemdUnit,
  renderMgmtPortalXrayConfig,
} from "./mgmtTunnelConfig";
import {
  DEFAULT_MGMT_REALITY_PORT,
  ensureMgmtTunnelPanelSettings,
  listEnabledMgmtTunnelsWithSshPort,
} from "./mgmtTunnelDb";
import { ensurePanelCdnPath } from "./mgmtTunnelCdnPath";

export type LocalExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type LocalExecFn = (script: string) => Promise<LocalExecResult>;

export type PortalApplyResult = {
  applied: boolean;
  activeTunnels: number;
  error?: string;
};

export async function defaultLocalExec(script: string): Promise<LocalExecResult> {
  const proc = Bun.spawn(["bash", "-euo", "pipefail", "-c", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function applyMgmtTunnelPortal(opts: {
  db: Database;
  masterKey: Uint8Array;
  localExec?: LocalExecFn;
}): Promise<PortalApplyResult> {
  const exec = opts.localExec ?? defaultLocalExec;
  const enabled = listEnabledMgmtTunnelsWithSshPort(opts.db);

  if (enabled.length === 0) {
    try {
      const res = await exec(`
if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now ${MGMT_PORTAL_SERVICE_NAME} 2>/dev/null || true
fi
rm -f ${MGMT_PORTAL_CONFIG_PATH}
`);
      if (res.code !== 0) {
        return {
          applied: false,
          activeTunnels: 0,
          error: res.stderr.trim() || `exit ${res.code}`,
        };
      }
      return { applied: true, activeTunnels: 0 };
    } catch (err) {
      return {
        applied: false,
        activeTunnels: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const panel = await ensureMgmtTunnelPanelSettings(opts.db, opts.masterKey);
  const panelCdnPath = ensurePanelCdnPath(opts.db);
  const config = renderMgmtPortalXrayConfig(enabled, { ...panel, cdnPath: panelCdnPath });
  const configJson = JSON.stringify(config, null, 2);

  const realityTunnels = enabled.filter((t) => t.mode === "vless-reality");
  const realityPort =
    realityTunnels.length > 0
      ? (realityTunnels.find((t) => t.reality_port != null)?.reality_port ??
        panel.realityPort ??
        DEFAULT_MGMT_REALITY_PORT)
      : null;

  const ufwStep =
    realityPort !== null
      ? `
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
  ufw allow ${realityPort}/tcp comment 'vpn-manager-mgmt-reality' >/dev/null 2>&1 || true
fi
`
      : "";

  const unitTemplate = renderMgmtPortalSystemdUnit("__XRAY_BIN__");

  const script = `
XRAY_BIN=""
INSTALLED_XRAY=0
for candidate in /usr/local/bin/xray /usr/bin/xray; do
  if [ -x "$candidate" ]; then
    XRAY_BIN="$candidate"
    break
  fi
done

if [ -z "$XRAY_BIN" ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "xray binary not found and panel is not running as root" >&2
    exit 1
  fi
  bash -c "$(curl -fsSL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install --without-geodata
  INSTALLED_XRAY=1
  for candidate in /usr/local/bin/xray /usr/bin/xray; do
    if [ -x "$candidate" ]; then
      XRAY_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$XRAY_BIN" ]; then
  echo "xray binary not found" >&2
  exit 1
fi

STOCK_CFG=/usr/local/etc/xray/config.json
if [ -f "$STOCK_CFG" ]; then
  compact=$(tr -d ' \\n\\r\\t' < "$STOCK_CFG" || true)
  has_inbounds=0
  if echo "$compact" | grep -q '"inbounds":\\[' && ! echo "$compact" | grep -q '"inbounds":\\[\\]'; then
    has_inbounds=1
  fi
  if [ "$has_inbounds" -eq 0 ]; then
  if [ "$INSTALLED_XRAY" -eq 1 ] || systemctl is-active --quiet xray.service 2>/dev/null; then
    systemctl disable --now xray.service 2>/dev/null || true
  fi
  fi
fi

install -d -m 700 /etc/vpn-manager-mgmt
cat > ${MGMT_PORTAL_CONFIG_PATH} <<'VPN_MANAGER_PORTAL_EOF'
${configJson}
VPN_MANAGER_PORTAL_EOF
chmod 600 ${MGMT_PORTAL_CONFIG_PATH}

"$XRAY_BIN" run -test -c ${MGMT_PORTAL_CONFIG_PATH}

cat > /etc/systemd/system/${MGMT_PORTAL_SERVICE_NAME} <<'VPN_MANAGER_PORTAL_UNIT_EOF'
${unitTemplate}
VPN_MANAGER_PORTAL_UNIT_EOF
sed -i "s|__XRAY_BIN__|\${XRAY_BIN}|g" /etc/systemd/system/${MGMT_PORTAL_SERVICE_NAME}

systemctl daemon-reload
systemctl enable --now ${MGMT_PORTAL_SERVICE_NAME}
systemctl restart ${MGMT_PORTAL_SERVICE_NAME}
${ufwStep}
`;

  try {
    const res = await exec(script);
    if (res.code !== 0) {
      return {
        applied: false,
        activeTunnels: enabled.length,
        error: res.stderr.trim() || res.stdout.trim() || `Portal apply exited ${res.code}`,
      };
    }
    return { applied: true, activeTunnels: enabled.length };
  } catch (err) {
    return {
      applied: false,
      activeTunnels: enabled.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
