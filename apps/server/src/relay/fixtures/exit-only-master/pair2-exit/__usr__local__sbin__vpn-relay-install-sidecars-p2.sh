#!/bin/bash
set -euo pipefail
command -v curl >/dev/null
command -v sha256sum >/dev/null

if [ -f "/usr/local/bin/hysteria" ] && [ "$(sha256sum "/usr/local/bin/hysteria" | awk '{print $1}')" = "3a1a9a46bfbcd2adfd0825dd59d51a26a884b9a9917a8e83a6161cb260bcaed9" ]; then
  echo "sidecar hysteria2: ok"
else
  rm -f "/usr/local/bin/hysteria"
  curl -fsSL --max-time 300 -o "/tmp/vpnmgr-hysteria2" "https://github.com/apernet/hysteria/releases/download/app/v2.5.2/hysteria-linux-amd64"
  mv "/tmp/vpnmgr-hysteria2" "/usr/local/bin/hysteria"
  chmod +x "/usr/local/bin/hysteria"
  [ "$(sha256sum "/usr/local/bin/hysteria" | awk '{print $1}')" = "3a1a9a46bfbcd2adfd0825dd59d51a26a884b9a9917a8e83a6161cb260bcaed9" ] || { echo "checksum failed for hysteria2"; exit 1; }
fi


if [ -f "/usr/local/bin/caddy" ] && [ "$(sha256sum "/usr/local/bin/caddy" | awk '{print $1}')" = "d3491373b2d78e4eaa3f498b42852d399d404b0df3f274bbee66d62c12084be0" ]; then
  echo "sidecar caddy: ok"
else
  rm -f "/usr/local/bin/caddy"
  curl -fsSL --max-time 300 -o "/tmp/vpnmgr-caddy" "https://github.com/caddyserver/caddy/releases/download/v2.8.4/caddy_2.8.4_linux_amd64.tar.gz"
  tar -xzf "/tmp/vpnmgr-caddy" -C /tmp caddy && mv "/tmp/caddy" "/usr/local/bin/caddy" && rm -f "/tmp/vpnmgr-caddy"
  chmod +x "/usr/local/bin/caddy"
  [ "$(sha256sum "/usr/local/bin/caddy" | awk '{print $1}')" = "d3491373b2d78e4eaa3f498b42852d399d404b0df3f274bbee66d62c12084be0" ] || { echo "checksum failed for caddy"; exit 1; }
fi

mkdir -p "/opt/vpn-manager/sidecars/p2/tuic" "/etc/vpn-relay/bb-1-2-exit"
ensure_cert() {
  local cert="$1" key="$2" cn="$3"
  if [ -f "$cert" ] && [ -f "$key" ]; then return 0; fi
  mkdir -p "$(dirname "$cert")"
  if ! openssl req -x509 -newkey rsa:2048 -nodes -keyout "$key" -out "$cert" -days 3650 -subj "/CN=$cn"; then
    echo "openssl failed to create certificate at $cert (isolated pair sidecar install)" >&2
    exit 1
  fi
}
ensure_cert "/opt/vpn-manager/sidecars/p2/tuic/tuic.crt" "/opt/vpn-manager/sidecars/p2/tuic/tuic.key" "relay-tuic"
ensure_cert "/etc/vpn-relay/bb-1-2-exit/udp-tls.crt" "/etc/vpn-relay/bb-1-2-exit/udp-tls.key" "relay-udp-tls"
