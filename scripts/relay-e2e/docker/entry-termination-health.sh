#!/bin/bash
# Post-apply health: active units and optional local protocol proofs (docker e2e).
set -euo pipefail
root=$(find /opt/vpn-manager/sidecars -maxdepth 3 -type d -name entry 2>/dev/null | head -1)
if [ -z "$root" ]; then
  echo "entry-termination-health: missing entry sidecar root" >&2
  exit 1
fi
if [ -f /docker/e2e-mode ]; then
  for u in $(systemctl list-units --type=service --all 'entry-*' --no-legend --no-pager 2>/dev/null | awk '{print $1}' || true); do
    [ -n "$u" ] || continue
    systemctl is-active --quiet "$u" || pgrep -af "$u" >/dev/null 2>&1 || {
      echo "entry-termination-health: unit/process not active: $u" >&2
      exit 1
    }
  done
  if [ -x /docker/hy2-proof-client.sh ] && [ -n "${ENTRY_HEALTH_HY2_SERVER:-}" ]; then
    env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER="$ENTRY_HEALTH_HY2_SERVER" HY2_AUTH="$ENTRY_HEALTH_HY2_AUTH" HY2_OBFS="${ENTRY_HEALTH_HY2_OBFS:-}" bash /docker/hy2-proof-client.sh
  fi
  if [ -x /docker/tuic-proof-client.sh ] && [ -n "${ENTRY_HEALTH_TUIC_SERVER:-}" ]; then
    bash /docker/tuic-proof-client.sh
  fi
  if [ -x /docker/xray-vision-proof.sh ] && [ -n "${ENTRY_HEALTH_VISION:-}" ]; then
    bash /docker/xray-vision-proof.sh
  fi
fi
echo ENTRY_TERMINATION_HEALTH_OK