#!/usr/bin/env bash
set -euo pipefail
# Re-render sidecar YAML/JSON from deployed files (same as production reload script entry point).
if [ -x /usr/local/sbin/vpn-relay-reload-sidecars.sh ]; then
  /usr/local/sbin/vpn-relay-reload-sidecars.sh
else
  pkill -HUP -f 'hysteria server' 2>/dev/null || pkill -f 'hysteria server' 2>/dev/null || true
  pkill -f 'sing-box run -c /opt/vpn-manager/test-tuic' 2>/dev/null || true
  sleep 1
  hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >/tmp/hy2.log 2>&1 &
  sing-box run -c /opt/vpn-manager/test-tuic/config.json >/tmp/tuic.log 2>&1 &
fi