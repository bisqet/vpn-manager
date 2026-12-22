import type { BackboneStack, RelayHealthSnapshot } from "./types";
import { BACKBONE_WATCH_DEFAULTS } from "./backboneWatch";

export type ParsedHealthProbe = {
  backboneActive: BackboneStack | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  detail: string | null;
};

/** Parse stdout from `buildExitHealthProbeScript()`. */
export function parseExitHealthProbeOutput(stdout: string): ParsedHealthProbe {
  const lines = stdout.trim().split("\n");
  const kv: Record<string, string> = {};
  for (const line of lines) {
    const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
    if (m) kv[m[1]!] = m[2]!.trim();
  }
  const active = kv.BACKBONE === "v4" || kv.BACKBONE === "v6" ? kv.BACKBONE : null;
  const parseBool = (k: string): boolean | null => {
    if (kv[k] === "1") return true;
    if (kv[k] === "0") return false;
    return null;
  };
  const detail = kv.DETAIL?.length ? kv.DETAIL : null;
  return {
    backboneActive: active,
    backboneV4Healthy: parseBool("V4_OK"),
    backboneV6Healthy: parseBool("V6_OK"),
    detail,
  };
}

export function mergeHealthSnapshot(
  exit: ParsedHealthProbe,
  entryDetail: string | null,
  checkedAt: string,
): RelayHealthSnapshot {
  const parts = [entryDetail, exit.detail].filter(Boolean);
  return {
    backboneActive: exit.backboneActive,
    backboneV4Healthy: exit.backboneV4Healthy,
    backboneV6Healthy: exit.backboneV6Healthy,
    lastCheckedAt: checkedAt,
    detail: parts.length ? parts.join("; ") : null,
  };
}

export function buildExitHealthProbeScript(opts?: {
  entryIpv4: string;
  entryIpv6?: string;
  controlPort: number;
}): string {
  const entryIpv4 = opts?.entryIpv4 ?? "ENTRY_IPV4";
  const entryIpv6 = opts?.entryIpv6 ?? "";
  const port = opts?.controlPort ?? 24680;
  const { probeSuccessMin, probeTimeoutSec } = BACKBONE_WATCH_DEFAULTS;
  return `set -euo pipefail
RELAY=/etc/vpn-relay
RU4='${entryIpv4}'
RU6='${entryIpv6}'
PORT=${port}
cur=v6
[ -f "$RELAY/backbone.active" ] && cur=$(cat "$RELAY/backbone.active" | tr -d '[:space:]')
probe_stack() {
  local stack=$1 host=$RU4
  [ "$stack" = v6 ] && host=$RU6
  [ -z "$host" ] && return 1
  local ok=0 pids=() p
  for i in 1 2 3; do timeout ${probeTimeoutSec} bash -c "echo >/dev/tcp/$host/$PORT" 2>/dev/null & pids+=($!); done
  for p in "\${pids[@]}"; do wait $p && ok=$((ok+1)); done
  [ $ok -ge ${probeSuccessMin} ]
}
v6_ok=0; v4_ok=0
probe_stack v6 && v6_ok=1 || true
probe_stack v4 && v4_ok=1 || true
relay_ok=0
fast_ok=0
if [ -f /etc/vpn-relay/backbone.json ]; then
  systemctl is-active --quiet vpn-backbone-xray-exit.service && relay_ok=1 || true
  [ -f /etc/vpn-relay/backbone.active-tier ] && cur=$(cat /etc/vpn-relay/backbone.active-tier | tr -d '[:space:]')
else
  systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
fi
if systemctl list-unit-files vpn-fast.service 2>/dev/null | grep -qE '^[^[:space:]]+'; then
  systemctl is-active --quiet vpn-fast.service && fast_ok=1 || true
else
  fast_ok=1
fi
echo BACKBONE=$cur
echo V6_OK=$v6_ok
echo V4_OK=$v4_ok
echo DETAIL=relay:$relay_ok fast:$fast_ok probes:v6=$v6_ok,v4=$v4_ok
`;
}

export function buildEntryHealthProbeScript(): string {
  return `set -euo pipefail
relay_ok=0
fast_ok=0
if [ -f /etc/vpn-relay/backbone.json ]; then
  systemctl is-active --quiet vpn-backbone.service && relay_ok=1 || true
else
  systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
fi
systemctl is-active --quiet vpn-fast.service && fast_ok=1 || true
echo DETAIL=entry_relay:$relay_ok entry_fast:$fast_ok
`;
}

/** Fails the shell when backbone or core units are unhealthy after apply restarts. */
export function buildRelayApplyHealthGateScript(
  side: "entry" | "exit",
  opts?: { entryIpv4: string; entryIpv6?: string; controlPort: number },
): string {
  if (side === "entry") {
    return `set -euo pipefail
probe=$(${buildEntryHealthProbeScript()})
echo "$probe"
echo "$probe" | grep -q 'entry_relay:1' || { echo "entry relay unhealthy" >&2; exit 1; }
echo "$probe" | grep -q 'entry_fast:1' || { echo "entry fast unhealthy" >&2; exit 1; }
`;
  }
  const entryIpv4 = opts?.entryIpv4 ?? "ENTRY_IPV4";
  const entryIpv6 = opts?.entryIpv6 ?? "";
  const controlPort = opts?.controlPort ?? 24680;
  return `set -euo pipefail
probe=$(${buildExitHealthProbeScript({ entryIpv4, entryIpv6, controlPort })})
echo "$probe"
cur=$(echo "$probe" | awk -F= '/^BACKBONE=/{print $2; exit}')
[ "$cur" = v4 ] || [ "$cur" = v6 ] || { echo "missing BACKBONE" >&2; exit 1; }
echo "$probe" | grep -q 'relay:1' || { echo "exit relay unhealthy" >&2; exit 1; }
echo "$probe" | grep -q 'fast:1' || { echo "exit fast unhealthy" >&2; exit 1; }
if [ "$cur" = v6 ]; then
  echo "$probe" | grep -q 'V6_OK=1' || { echo "v6 backbone probe failed" >&2; exit 1; }
else
  echo "$probe" | grep -q 'V4_OK=1' || { echo "v4 backbone probe failed" >&2; exit 1; }
fi
`;
}