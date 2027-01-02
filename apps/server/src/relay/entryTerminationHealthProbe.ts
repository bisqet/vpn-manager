import type { RelayRenderContext } from "./relayRenderContext";
import { entrySidecarsRoot } from "./relayEntrySidecarRender";
import { backboneLayout } from "./relayBackboneLayout";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Remote bash: post-apply entry termination health (units + optional protocol handshakes). */
export function buildEntryTerminationHealthProbeShell(opts: {
  mode: "early_terminate" | "exit_only";
  terminatorUnits: string[];
  renderCtx: RelayRenderContext;
}): string {
  const root = entrySidecarsRoot(opts.renderCtx);
  const layout = backboneLayout(opts.renderCtx);
  const unitChecks = opts.terminatorUnits
    .map(
      (u) =>
        `systemctl is-active --quiet ${shellQuote(u)} || { echo "terminator not active: ${u}" >&2; exit 1; }`,
    )
    .join("\n");

  const dockerHealthBlock = `[ -f /docker/e2e-mode ] && [ -x /docker/entry-termination-health.sh ]`;

  const exportHealthEnv = `set -euo pipefail
root=${shellQuote(root)}
if [ ! -d "$root" ] && [ "${opts.mode}" = "early_terminate" ]; then
  echo "entry health: missing sidecar root ${root}" >&2
  exit 1
fi
if [ -f "$root/hy2/config.yaml" ]; then
  hy2cfg="$root/hy2/config.yaml"
  hy2port=$(awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' "$hy2cfg")
  hy2obfs=$(awk '/^obfs:/{o=1} o&&/password:/{print $2; exit}' "$hy2cfg")
  hy2user=$(awk '/userpass:/{u=1; next} u&&/^[[:space:]]+[^[:space:]]+:/{sub(/:$/,"",$1); print $1; exit}' "$hy2cfg")
  if [ -n "$hy2port" ] && [ -n "$hy2obfs" ] && [ -n "$hy2user" ]; then
    export ENTRY_HEALTH_HY2_SERVER="127.0.0.1:$hy2port"
    export ENTRY_HEALTH_HY2_AUTH="$hy2user:$hy2user"
    export ENTRY_HEALTH_HY2_OBFS="$hy2obfs"
  fi
fi
if [ -f "$root/tuic/config.json" ] && command -v python3 >/dev/null 2>&1; then
  tuicport=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); print(next(i['listen_port'] for i in c.get('inbounds',[]) if i.get('type')=='tuic'))" "$root/tuic/config.json" 2>/dev/null || true)
  tuictoken=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); u=c['inbounds'][0]['users'][0]; print(u.get('password') or u.get('uuid') or '')" "$root/tuic/config.json" 2>/dev/null || true)
  if [ -n "$tuicport" ] && [ -n "$tuictoken" ]; then
    export ENTRY_HEALTH_TUIC_SERVER="127.0.0.1:$tuicport"
    export TUIC_TOKEN="$tuictoken"
    export TUIC_ENTRY="127.0.0.1"
    export TUIC_PORT="$tuicport"
    export TUIC_SERVER_CONFIG="$root/tuic/config.json"
  fi
fi
if [ -f "$root/vless-vision/config.json" ]; then
  export ENTRY_HEALTH_VISION=1
  visionport=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1]));
ibs=[i for i in c.get('inbounds',[]) if i.get('type')=='vless' and i.get('tls',{}).get('reality')];
print(ibs[0]['listen_port'] if ibs else '')" "$root/vless-vision/config.json" 2>/dev/null || true)
  vtoken=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); print(c['inbounds'][0]['users'][0]['uuid'])" "$root/vless-vision/config.json" 2>/dev/null || true)
  if [ -n "$visionport" ] && [ -n "$vtoken" ]; then
    export XRAY_PROOF_TOKEN="$vtoken"
    export XRAY_ENTRY_TCP="127.0.0.1:$visionport"
  fi
fi
`;

  const prodHy2Probe = `probe_entry_hy2_local() {
  [ -f "$root/hy2/config.yaml" ] || return 0
  local cfg="$root/hy2/config.yaml" port obfs user socks=11083
  port=$(awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' "$cfg")
  obfs=$(awk '/^obfs:/{o=1} o&&/password:/{print $2; exit}' "$cfg")
  user=$(awk '/userpass:/{u=1; next} u&&/^[[:space:]]+[^[:space:]]+:/{sub(/:$/,"",$1); print $1; exit}' "$cfg")
  [ -n "$port" ] && [ -n "$obfs" ] && [ -n "$user" ] || { echo "hy2 health: parse failed" >&2; exit 1; }
  pkill -f "hysteria client -c /tmp/vpnmgr-hy2-health.yaml" 2>/dev/null || true
  cat > /tmp/vpnmgr-hy2-health.yaml <<EOF
server: 127.0.0.1:\${port}
auth: \${user}:\${user}
obfs:
  type: salamander
  salamander:
    password: \${obfs}
tls:
  sni: relay
  insecure: true
socks5:
  listen: 127.0.0.1:\${socks}
EOF
  /usr/local/bin/hysteria client -c /tmp/vpnmgr-hy2-health.yaml >/tmp/vpnmgr-hy2-health.log 2>&1 &
  local pid=$!
  for _ in $(seq 1 15); do
    ss -ltnH 2>/dev/null | grep -qE ":\${socks}([[:space:]]|$)" && break
    sleep 1
  done
  ss -ltnH 2>/dev/null | grep -qE ":\${socks}([[:space:]]|$)" || { kill "$pid" 2>/dev/null || true; echo "hy2 health: client socks not up" >&2; exit 1; }
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}`;

  const prodBackboneProbe = `probe_entry_backbone_active() {
  local u=${shellQuote(layout.backboneUnit)}
  systemctl is-active --quiet "$u" || { echo "entry backbone unit inactive: $u" >&2; exit 1; }
  local cfg=${shellQuote(layout.xrayConfigPath)}
  [ -f "$cfg" ] || { echo "entry backbone config missing" >&2; exit 1; }
  pgrep -x xray >/dev/null || { echo "entry backbone: xray not running" >&2; exit 1; }
}`;

  if (opts.mode === "early_terminate") {
    return `${exportHealthEnv}
${prodHy2Probe}
${unitChecks}
${prodBackboneProbe}
if ${dockerHealthBlock}; then
  /docker/entry-termination-health.sh
else
  probe_entry_hy2_local
  if [ -f "$root/tuic/config.json" ]; then
    /usr/local/bin/sing-box check -c "$root/tuic/config.json"
  fi
  if [ -f "$root/vless-vision/config.json" ]; then
    /usr/local/bin/sing-box check -c "$root/vless-vision/config.json"
  fi
fi
echo ENTRY_TERMINATION_HEALTH_OK
`;
  }

  return `set -euo pipefail
${prodBackboneProbe}
echo ENTRY_TERMINATION_HEALTH_OK
`;
}