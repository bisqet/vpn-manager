#!/bin/bash
set -euo pipefail
RULES="/opt/vpn-manager/geo"
GOOD="/var/lib/vpn-relay/geo-last-good"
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
fetch "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/category-ru.srs" "$RULES/geosite-category-ru.srs"
fetch "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/ru.srs" "$RULES/geoip-ru.srs"
