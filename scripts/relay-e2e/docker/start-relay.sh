#!/bin/bash
set -uo pipefail
ROLE="${ROLE:-entry}"
FIX="/fixtures/${ROLE}"
mkdir -p /etc/vpn-relay /usr/local/sbin /var/lib/vpn-subs/incoming /var/lib/vpn-subs/current
install_file() {
  local src="$1" dst="$2"
  [ -f "$src" ] && cp "$src" "$dst"
}

install_all_fixtures() {
  for src in "$FIX"/*; do
    [ -f "$src" ] || continue
    local rel dst
    rel="$(basename "$src")"
    dst="/$(echo "$rel" | tr '_' '/')"
    mkdir -p "$(dirname "$dst")"
    cp "$src" "$dst"
  done
}

if [ "$ROLE" = entry ]; then
  install_all_fixtures
  if [ ! -f /etc/vpn-relay/rathole-server.toml ]; then
    echo "relay-e2e entry: fixture install failed (empty ${FIX}?)" >&2
    ls -la "$FIX" 2>&1 | head -30 >&2 || true
    exit 1
  fi
  chmod +x /usr/local/sbin/*.sh /usr/local/bin/* 2>/dev/null || true
  if [ -f /docker/e2e-sidecar-systemctl ]; then
    install -m 0755 /docker/e2e-sidecar-systemctl /usr/local/bin/systemctl
    mkdir -p /var/lib/vpn-e2e/unit-ts
  fi
  sysctl -w net.ipv4.ip_forward=1 >/dev/null
  sysctl -w net.ipv6.conf.all.disable_ipv6=0 2>/dev/null || true
  bash /docker/seventh-pass-seed.sh 2>/dev/null || true
  /usr/sbin/sshd
  /usr/local/sbin/vpn-relay-fw.sh || true
  rathole -s /etc/vpn-relay/rathole-server.toml &
  entry_stub_ip=172.30.0.10
  if [ -f /etc/vpn-relay/fast.json ]; then
    sing-box run -c /etc/vpn-relay/fast.json &
    for _ in $(seq 1 60); do
      pgrep -x sing-box >/dev/null || { sleep 1; continue; }
      if ip -4 addr show dev fast0 2>/dev/null | grep -q 10.67.67.1; then entry_stub_ip=10.67.67.1; break; fi
      sleep 1
    done
  fi
  python3 /docker/stub-marker-http.py RU_ENTRY_MARKER 18880 "$entry_stub_ip" &
  python3 /docker/stub-egress-sink.py 19981 0.0.0.0 &
  python3 /docker/stub-dns-sink.py 5353 19982 &
else
  install_all_fixtures
  if [ ! -f /etc/vpn-relay/rathole-client.v4.toml ]; then
    echo "relay-e2e exit: fixture install failed (empty ${FIX}?)" >&2
    ls -la "$FIX" 2>&1 | head -30 >&2 || true
    exit 1
  fi
  chmod +x /usr/local/sbin/*.sh /usr/local/bin/* 2>/dev/null || true
  install -m 0755 /docker/e2e-sidecar-systemctl /usr/local/bin/systemctl
  install -m 0755 /docker/e2e-restart-sidecar-unit.sh /docker/e2e-restart-sidecar-unit.sh
  mkdir -p /var/lib/vpn-e2e/unit-ts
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
  /usr/sbin/sshd
  bash /docker/activate-stack.sh v4
  bash /docker/backbone-watch-docker.sh &
  if [ ! -f /opt/vpn-manager/test-hy2/config.yaml ]; then
    echo "missing /opt/vpn-manager/test-hy2/config.yaml" >&2
    ls -la "$FIX" | head -20 >&2 || true
  fi
  /usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >/tmp/hy2.log 2>&1 &
  sleep 2
  python3 /docker/stub-marker-http.py EXIT_FOREIGN_MARKER 18881 0.0.0.0 &
  if [ -x /usr/local/sbin/vpn-fast-nat.sh ]; then
    /usr/local/sbin/vpn-fast-nat.sh || true
  fi
fi
sleep 8
exec sleep infinity