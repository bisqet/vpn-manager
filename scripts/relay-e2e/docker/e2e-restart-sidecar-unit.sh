#!/usr/bin/env bash
# Restarts one legacy sidecar unit in docker e2e (no full systemd).
set -euo pipefail
unit="${1:?unit}"
mkdir -p /var/lib/vpn-e2e/unit-ts
tsfile="/var/lib/vpn-e2e/unit-ts/${unit}"
kill_() { pkill -f "$1" 2>/dev/null || true; }
case "$unit" in
  test-hy2.service)
    kill_ "hysteria server -c /opt/vpn-manager/test-hy2"
    hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >>/tmp/hy2.log 2>&1 &
    ;;
  test-hy2-b.service)
    kill_ "hysteria server -c /opt/vpn-manager/test-hy2-b"
    if [ -f /opt/vpn-manager/test-hy2-b/config.yaml ]; then
      hysteria server -c /opt/vpn-manager/test-hy2-b/config.yaml >>/tmp/hy2b.log 2>&1 &
    fi
    ;;
  test-tuic.service)
    kill_ "sing-box run -c /opt/vpn-manager/test-tuic"
    sing-box run -c /opt/vpn-manager/test-tuic/config.json >>/tmp/tuic-server.log 2>&1 &
    ;;
  test-vless-vision.service)
    kill_ "sing-box run -c /opt/vpn-manager/test-vless-vision"
    if [ -f /opt/vpn-manager/test-vless-vision/config.json ]; then
      sing-box run -c /opt/vpn-manager/test-vless-vision/config.json >>/tmp/vision.log 2>&1 &
    fi
    ;;
  test-selfsteal-caddy.service)
    kill_ "caddy run"
    if [ -f /opt/vpn-manager/test-selfsteal/Caddyfile ] && command -v caddy >/dev/null 2>&1; then
      caddy run --config /opt/vpn-manager/test-selfsteal/Caddyfile >>/tmp/caddy.log 2>&1 &
    fi
    ;;
  *)
    echo "e2e restart: unknown unit $unit" >&2
    exit 1
    ;;
esac
date -Iseconds >"$tsfile"
sleep 0.3