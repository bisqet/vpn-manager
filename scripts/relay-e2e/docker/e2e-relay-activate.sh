#!/usr/bin/env bash
# Starts relay stack without systemd (docker e2e).
set -euo pipefail
ROLE="${1:-}"
RELAY_ETC=/etc/vpn-relay

start_bg() {
  local label="$1"
  shift
  "$@" &
  echo "started $label pid=$!"
}

kill_() {
  pkill -f "$1" 2>/dev/null || true
}

if [ "$ROLE" = entry ]; then
  pkill -x rathole 2>/dev/null || true
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "nginx:"
  kill_ "vpn-subs/server.py"
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  chmod +x /usr/local/sbin/vpn-relay-fw.sh 2>/dev/null || true
  /usr/local/sbin/vpn-relay-fw.sh || true
  rathole -s "${RELAY_ETC}/rathole-server.toml" >>/tmp/rathole-entry.log 2>&1 &
  echo "started rathole-entry pid=$!"
  for _ in $(seq 1 45); do
    pgrep -x rathole >/dev/null && ss -tlnp 2>/dev/null | grep -qE ':24680\s' && break
    sleep 1
  done
  if ! pgrep -x rathole >/dev/null || ! ss -tlnp 2>/dev/null | grep -qE ':24680\s'; then
    echo "entry rathole failed; log and config:" >&2
    cat /tmp/rathole-entry.log >&2 || true
    cat "${RELAY_ETC}/rathole-server.toml" >&2 || true
    exit 1
  fi
  if [ -f "${RELAY_ETC}/fast.json" ]; then
    start_bg sing-box sing-box run -c "${RELAY_ETC}/fast.json"
    for _ in $(seq 1 60); do
      ip -4 addr show dev fast0 2>/dev/null | grep -q 10.67.67.1 && break
      sleep 1
    done
  fi
  ENTRY_IP=$(hostname -I | awk '{print $1}')
  mkdir -p "/etc/letsencrypt/live/${ENTRY_IP}"
  if [ ! -f "/etc/letsencrypt/live/${ENTRY_IP}/fullchain.pem" ]; then
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout "/etc/letsencrypt/live/${ENTRY_IP}/privkey.pem" \
      -out "/etc/letsencrypt/live/${ENTRY_IP}/fullchain.pem" \
      -days 1 -subj "/CN=${ENTRY_IP}" 2>/dev/null
  fi
  start_bg subs-http python3 /usr/local/lib/vpn-subs/server.py
  nginx -t
  nginx -s reload 2>/dev/null || nginx || true
  exit 0
fi

sidecar_cfg() {
  local subdir="$1"
  local ext="$2"
  local legacy="$3"
  local p
  for p in /opt/vpn-manager/sidecars/*/"$subdir"/config."$ext"; do
    if [ -f "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  echo "$legacy"
}

if [ "$ROLE" = exit ]; then
  kill_ "rathole -c ${RELAY_ETC}/rathole-client.toml"
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "hysteria server"
  pkill -f 'sing-box run -c /opt/vpn-manager' 2>/dev/null || true
  pkill -x xray 2>/dev/null || true
  sleep 1
  kill_ "exit-bundle-http.py"
  cur=v6
  if [ -f /docker/e2e-mode ]; then cur=v4; fi
  if [ -f "${RELAY_ETC}/backbone.active" ]; then
    cur=$(tr -d '[:space:]' < "${RELAY_ETC}/backbone.active")
    if [ -f /docker/e2e-mode ]; then cur=v4; fi
  fi
  echo "$cur" > "${RELAY_ETC}/backbone.active"
  cp -f "${RELAY_ETC}/rathole-client.${cur}.toml" "${RELAY_ETC}/rathole-client.toml"
  if [ -f "${RELAY_ETC}/fast.${cur}.json" ]; then
    cp -f "${RELAY_ETC}/fast.${cur}.json" "${RELAY_ETC}/fast.json"
  fi
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  chmod +x /usr/local/sbin/vpn-backbone-watch.sh 2>/dev/null || true
  chmod +x /usr/local/sbin/vpn-fast-nat.sh 2>/dev/null || true
  HY2_CFG="$(sidecar_cfg hy2 yaml /opt/vpn-manager/test-hy2/config.yaml)"
  TUIC_CFG="$(sidecar_cfg tuic json /opt/vpn-manager/test-tuic/config.json)"
  VISION_CFG="$(sidecar_cfg vless-vision json "")"
  HY2_DIR="$(dirname "$HY2_CFG")"
  if [ -f "$HY2_CFG" ]; then
    if [ ! -f "${HY2_DIR}/tls.crt" ]; then
      openssl req -x509 -nodes -newkey rsa:2048 \
        -keyout "${HY2_DIR}/tls.key" \
        -out "${HY2_DIR}/tls.crt" \
        -days 1 -subj "/CN=relay" 2>/dev/null
    fi
    if ! grep -q '^tls:' "$HY2_CFG"; then
      printf '\ntls:\n  cert: %s/tls.crt\n  key: %s/tls.key\n' "$HY2_DIR" "$HY2_DIR" \
        >> "$HY2_CFG"
    fi
  fi
  TUIC_DIR="$(dirname "$TUIC_CFG")"
  mkdir -p "$TUIC_DIR"
  if [ ! -f "${TUIC_DIR}/tuic.crt" ]; then
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout "${TUIC_DIR}/tuic.key" \
      -out "${TUIC_DIR}/tuic.crt" \
      -days 1 -subj "/CN=relay-tuic" 2>/dev/null
  fi
  for s in /usr/local/sbin/vpn-relay-reload-sidecars-*.sh; do
    if [ -x "$s" ]; then
      "$s" 2>/dev/null || true
      break
    fi
  done
  if [ -x /usr/local/sbin/vpn-relay-reload-sidecars.sh ]; then
    /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
  fi
  start_bg rathole rathole -c "${RELAY_ETC}/rathole-client.toml"
  if [ -f "${RELAY_ETC}/fast.json" ]; then
    start_bg sing-box-wg sing-box run -c "${RELAY_ETC}/fast.json"
  fi
  HY2_LISTEN_PORT="$(grep -E '^listen:' "$HY2_CFG" 2>/dev/null | head -1 | sed -E 's/^listen:[[:space:]]*:?([0-9]+).*/\1/')"
  HY2_LISTEN_PORT="${HY2_LISTEN_PORT:-443}"
  hysteria server -c "$HY2_CFG" >>/tmp/hy2.log 2>&1 &
  echo "started hy2 pid=$! (listen ${HY2_LISTEN_PORT})"
  for _ in $(seq 1 45); do
    ss -ulnp 2>/dev/null | grep -qE ":${HY2_LISTEN_PORT}\\s" && break
    sleep 1
  done
  if ! ss -ulnp 2>/dev/null | grep -qE ":${HY2_LISTEN_PORT}\\s"; then
    echo "hysteria did not bind UDP :${HY2_LISTEN_PORT}; config and log:" >&2
    cat "$HY2_CFG" >&2 || true
    cat /tmp/hy2.log >&2 || true
    exit 1
  fi
  start_bg tuic sh -c "sing-box run -c ${TUIC_CFG} >>/tmp/tuic-server.log 2>&1"
  if [ -n "$VISION_CFG" ]; then
    start_bg vision-sni443 sh -c "sing-box run -c ${VISION_CFG} >>/tmp/vision-sni443.log 2>&1"
  fi
  if [ -f /usr/local/etc/xray/e2e-config.json ]; then
    start_bg xray xray run -c /usr/local/etc/xray/e2e-config.json
  fi
  chmod +x /usr/local/lib/vpn-subs/exit-bundle-http.py 2>/dev/null || true
  VPN_SUBS_HTTP_BIND=0.0.0.0 start_bg subs-bundle python3 /usr/local/lib/vpn-subs/exit-bundle-http.py
  if [ -x /usr/local/sbin/vpn-fast-nat.sh ]; then
    /usr/local/sbin/vpn-fast-nat.sh || true
  fi
  /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
  pkill -f 'stub-marker-http.py EXIT_FOREIGN_MARKER' 2>/dev/null || true
  python3 /docker/stub-marker-http.py EXIT_FOREIGN_MARKER 18881 0.0.0.0 >>/tmp/exit-marker.log 2>&1 &
  exit 0
fi

echo "usage: e2e-relay-activate.sh entry|exit" >&2
exit 1