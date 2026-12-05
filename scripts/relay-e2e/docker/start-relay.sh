#!/bin/bash
set -uo pipefail
ROLE="${ROLE:-entry}"
FIX="/fixtures/${ROLE}"
mkdir -p /etc/vpn-relay /usr/local/sbin /var/lib/vpn-subs/incoming /var/lib/vpn-subs/current
/usr/sbin/sshd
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
  sysctl -w net.ipv4.ip_forward=1 >/dev/null
  sysctl -w net.ipv6.conf.all.disable_ipv6=0 2>/dev/null || true
  bash /docker/seventh-pass-seed.sh 2>/dev/null || true
  /usr/local/sbin/vpn-relay-fw.sh || true
  rathole -s /etc/vpn-relay/rathole-server.toml &
  sing-box run -c /etc/vpn-relay/fast.json &
  for _ in $(seq 1 60); do
    pgrep -x sing-box >/dev/null || { sleep 1; continue; }
    if ip -4 addr show dev fast0 2>/dev/null | grep -q 10.67.67.1; then break; fi
    sleep 1
  done
  python3 /docker/stub-marker-http.py RU_ENTRY_MARKER 18880 10.67.67.1 &
else
  install_file "$FIX/etc_vpn-relay_rathole-client.v6.toml" /etc/vpn-relay/rathole-client.v6.toml
  install_file "$FIX/etc_vpn-relay_rathole-client.v4.toml" /etc/vpn-relay/rathole-client.v4.toml
  install_file "$FIX/etc_vpn-relay_fast.v6.json" /etc/vpn-relay/fast.v6.json
  install_file "$FIX/etc_vpn-relay_fast.v4.json" /etc/vpn-relay/fast.v4.json
  install_file "$FIX/usr_local_sbin_vpn-fast-nat.sh" /usr/local/sbin/vpn-fast-nat.sh
  install_file "$FIX/etc_vpn-relay_ruexit-awg.nft" /etc/vpn-relay/ruexit-awg.nft
  chmod +x /usr/local/sbin/vpn-fast-nat.sh 2>/dev/null || true
  sysctl -w net.ipv4.ip_forward=1 >/dev/null
  export RU4=172.30.0.10 RU6=fd90::10 PORT=24680 INTERVAL=1 FAIL_LIMIT=2 BACK_LIMIT=5
  mkdir -p /opt/vpn-manager/test-hy2
  install_file "$FIX/opt_vpn-manager_test-hy2_config.yaml" /opt/vpn-manager/test-hy2/config.yaml
  openssl req -x509 -nodes -newkey rsa:2048 \
    -keyout /opt/vpn-manager/test-hy2/tls.key \
    -out /opt/vpn-manager/test-hy2/tls.crt \
    -days 1 -subj "/CN=relay" 2>/dev/null
  printf '\ntls:\n  cert: /opt/vpn-manager/test-hy2/tls.crt\n  key: /opt/vpn-manager/test-hy2/tls.key\n' \
    >> /opt/vpn-manager/test-hy2/config.yaml
  bash /docker/seventh-pass-seed.sh 2>/dev/null || true
  bash /docker/activate-stack.sh v4
  bash /docker/backbone-watch-docker.sh &
  if [ ! -f /opt/vpn-manager/test-hy2/config.yaml ]; then
    echo "missing /opt/vpn-manager/test-hy2/config.yaml" >&2
    ls -la "$FIX" | head -20 >&2 || true
  fi
  /usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >/tmp/hy2.log 2>&1 &
  sleep 2
  python3 /docker/stub-marker-http.py EXIT_FOREIGN_MARKER 18881 0.0.0.0 &
  /usr/local/sbin/vpn-fast-nat.sh || true
fi
sleep 8
exec sleep infinity