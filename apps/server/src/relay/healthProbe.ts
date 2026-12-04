import type { BackboneStack, RelayHealthSnapshot } from "./types";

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

export function buildExitHealthProbeScript(): string {
  return `set -euo pipefail
RELAY=/etc/vpn-relay
cur=v6
[ -f "$RELAY/backbone.active" ] && cur=$(cat "$RELAY/backbone.active" | tr -d '[:space:]')
v6_ok=0
v4_ok=0
relay_ok=0
fast_ok=0
systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
systemctl is-active --quiet vpn-fast.service && fast_ok=1 || true
if [ -f "$RELAY/fast.v6.json" ] && [ "$relay_ok" = 1 ] && [ "$fast_ok" = 1 ]; then
  if [ "$cur" = v6 ]; then v6_ok=1; fi
  if [ -f "$RELAY/fast.v4.json" ] && [ "$cur" = v4 ]; then v4_ok=1; fi
  if [ "$cur" = v6 ] && [ -f "$RELAY/fast.v4.json" ]; then v4_ok=1; fi
  if [ "$cur" = v4 ]; then v6_ok=0; fi
fi
echo BACKBONE=$cur
echo V6_OK=$v6_ok
echo V4_OK=$v4_ok
echo DETAIL=relay:$relay_ok fast:$fast_ok
`;
}

export function buildEntryHealthProbeScript(): string {
  return `set -euo pipefail
relay_ok=0
fast_ok=0
systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
systemctl is-active --quiet vpn-fast.service && fast_ok=1 || true
echo DETAIL=entry_relay:$relay_ok entry_fast:$fast_ok
`;
}