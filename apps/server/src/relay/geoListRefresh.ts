import { GEOSITE_CATEGORY_RU_SRS, GEOIP_RU_SRS } from "./routingPatch";

export function renderGeoRefreshScript(side: "entry" | "exit"): string {
  const rulesDir = side === "entry" ? "/etc/vpn-relay/rules" : "/opt/vpn-manager/geo";
  const goodDir = "/var/lib/vpn-relay/geo-last-good";
  return `#!/bin/bash
set -euo pipefail
RULES="${rulesDir}"
GOOD="${goodDir}"
mkdir -p "$RULES" "$GOOD"
fetch() {
  local url="$1" out="$2"
  if curl -fsSL --max-time 60 "$url" -o "$out.part"; then
    mv -f "$out.part" "$out"
    cp -f "$out" "$GOOD/$(basename "$out")"
    return 0
  fi
  rm -f "$out.part"
  if [ -f "$GOOD/$(basename "$out")" ]; then
    cp -f "$GOOD/$(basename "$out")" "$out"
    logger -t vpn-geo-refresh "last-good $(basename "$out")"
    return 0
  fi
  logger -t vpn-geo-refresh "WARN missing $(basename "$out")"
  return 0
}
fetch "${GEOSITE_CATEGORY_RU_SRS}" "$RULES/geosite-category-ru.srs"
fetch "${GEOIP_RU_SRS}" "$RULES/geoip-ru.srs"
`;
}

export function renderGeoRefreshTimerUnit(): string {
  return `[Timer]
OnBootSec=5min
OnUnitActiveSec=24h
Persistent=true

[Install]
WantedBy=timers.target
`;
}

export function renderGeoRefreshServiceUnit(side: "entry" | "exit"): string {
  return `[Unit]
Description=Refresh RU geo rule-sets (${side})

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/vpn-geo-refresh-${side}.sh
`;
}