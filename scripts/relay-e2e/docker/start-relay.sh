#!/bin/bash
set -euo pipefail
ROLE="${ROLE:-entry}"
FIX="/fixtures/${ROLE}"
mkdir -p /etc/vpn-relay /usr/local/sbin
install_file() {
  local src="$1" dst="$2"
  [ -f "$src" ] && cp "$src" "$dst"
}
if [ "$ROLE" = entry ]; then
  install_file "$FIX/etc_vpn-relay_rathole-server.toml" /etc/vpn-relay/rathole-server.toml
  install_file "$FIX/etc_vpn-relay_fast.json" /etc/vpn-relay/fast.json
  install_file "$FIX/usr_local_sbin_vpn-relay-fw.sh" /usr/local/sbin/vpn-relay-fw.sh
  install_file "$FIX/usr_local_sbin_vpn-fast-check.sh" /usr/local/sbin/vpn-fast-check.sh
  chmod +x /usr/local/sbin/*.sh 2>/dev/null || true
  sysctl -w net.ipv4.ip_forward=1
  python3 -m http.server 18880 --bind 10.67.67.1 &
  rathole -s /etc/vpn-relay/rathole-server.toml &
  sing-box run -c /etc/vpn-relay/fast.json &
else
  install_file "$FIX/etc_vpn-relay_rathole-client.v6.toml" /etc/vpn-relay/rathole-client.toml
  install_file "$FIX/etc_vpn-relay_fast.v6.json" /etc/vpn-relay/fast.json
  install_file "$FIX/usr_local_sbin_vpn-fast-nat.sh" /usr/local/sbin/vpn-fast-nat.sh
  chmod +x /usr/local/sbin/vpn-fast-nat.sh 2>/dev/null || true
  echo v6 > /etc/vpn-relay/backbone.active
  sysctl -w net.ipv4.ip_forward=1
  python3 -m http.server 18881 --bind 0.0.0.0 &
  rathole -c /etc/vpn-relay/rathole-client.toml &
  sing-box run -c /etc/vpn-relay/fast.json &
  /usr/local/sbin/vpn-fast-nat.sh || true
fi
sleep 5
wait -n || true
exec sleep infinity