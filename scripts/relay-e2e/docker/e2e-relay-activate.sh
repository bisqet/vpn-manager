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
  tiered_entry=0
  for _bb in /etc/vpn-relay/bb-*-entry/backbone.json; do
    [ -f "$_bb" ] && tiered_entry=1 && break
  done
  if [ "$tiered_entry" = "0" ]; then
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
  else
    echo "entry tiered backbone present; skipping rathole-server"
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
  nginx || true
  while IFS= read -r hy2cfg; do
    [ -n "$hy2cfg" ] || continue
    [ -f "$hy2cfg" ] || continue
    tls_dir="$(dirname "$hy2cfg")/../tls"
    mkdir -p "$tls_dir"
    if [ ! -f "$tls_dir/tls.crt" ] && [ -f "$(dirname "$hy2cfg")/../../tuic/tuic.crt" ]; then
      cp -f "$(dirname "$hy2cfg")/../../tuic/tuic.crt" "$tls_dir/tls.crt"
      cp -f "$(dirname "$hy2cfg")/../../tuic/tuic.key" "$tls_dir/tls.key"
    fi
    if [ ! -f "$tls_dir/tls.crt" ]; then
      openssl req -x509 -nodes -newkey rsa:2048 \
        -keyout "$tls_dir/tls.key" \
        -out "$tls_dir/tls.crt" \
        -days 1 -subj "/CN=relay.test" 2>/dev/null
    fi
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/hy2/config.yaml' 2>/dev/null || true)
  while IFS= read -r hy2cfg; do
    [ -n "$hy2cfg" ] || continue
    [ -f "$hy2cfg" ] || continue
    hy2_port="$(grep -E '^listen:' "$hy2cfg" | head -1 | sed -E 's/.*:([0-9]+).*/\1/')"
    kill_ "hysteria server -c ${hy2cfg}"
    hysteria server -c "$hy2cfg" >>"/tmp/entry-hy2-$(basename "$(dirname "$(dirname "$hy2cfg")")").log" 2>&1 &
    echo "started entry hysteria pid=$! config=${hy2cfg}"
    if [ -n "$hy2_port" ]; then
      for _ in $(seq 1 30); do
        ss -lunpH 2>/dev/null | grep -qE ":${hy2_port}\\b" && break
        sleep 1
      done
    fi
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/hy2/config.yaml' 2>/dev/null || true)
  for cfg in /etc/vpn-relay/bb-*-entry/backbone.json; do
    [ -f "$cfg" ] || continue
    dir=$(dirname "$cfg")
    kill_ "xray run -c ${dir}/backbone.json"
    if [ -f "${dir}/backbone-active-routing.json" ]; then
      xray run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone.log 2>&1 &
    else
      xray run -c "$cfg" >>/tmp/entry-xray-backbone.log 2>&1 &
    fi
    echo "started entry backbone xray pid=$! config=${cfg}"
  done
  exit 0
fi

if [ "$ROLE" = exit ]; then
  kill_ "rathole -c ${RELAY_ETC}/rathole-client.toml"
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "hysteria server"
  kill_ "sing-box run -c /opt/vpn-manager/test-tuic"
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
  if [ -f /opt/vpn-manager/test-hy2/config.yaml ]; then
    if [ ! -f /opt/vpn-manager/test-hy2/tls.crt ]; then
      openssl req -x509 -nodes -newkey rsa:2048 \
        -keyout /opt/vpn-manager/test-hy2/tls.key \
        -out /opt/vpn-manager/test-hy2/tls.crt \
        -days 1 -subj "/CN=relay" 2>/dev/null
    fi
    if ! grep -q '^tls:' /opt/vpn-manager/test-hy2/config.yaml; then
      printf '\ntls:\n  cert: /opt/vpn-manager/test-hy2/tls.crt\n  key: /opt/vpn-manager/test-hy2/tls.key\n' \
        >> /opt/vpn-manager/test-hy2/config.yaml
    fi
  fi
  mkdir -p /opt/vpn-manager/test-tuic
  if [ ! -f /opt/vpn-manager/test-tuic/tuic.crt ]; then
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout /opt/vpn-manager/test-tuic/tuic.key \
      -out /opt/vpn-manager/test-tuic/tuic.crt \
      -days 1 -subj "/CN=relay-tuic" 2>/dev/null
  fi
  tiered_exit=0
  for _bb in /etc/vpn-relay/bb-*-exit/backbone.json; do
    [ -f "$_bb" ] && tiered_exit=1 && break
  done
  if [ "$tiered_exit" = "1" ]; then
    for reload in /usr/local/sbin/vpn-relay-reload-sidecars*.sh; do
      [ -x "$reload" ] || continue
      "$reload" 2>/dev/null || true
    done
    for cfg in /etc/vpn-relay/bb-*-exit/backbone.json; do
      [ -f "$cfg" ] || continue
      dir=$(dirname "$cfg")
      kill_ "xray run -c ${dir}/backbone.json"
      if [ -f "${dir}/backbone-active-routing.json" ]; then
        xray run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/exit-xray-backbone.log 2>&1 &
      else
        xray run -c "$cfg" >>/tmp/exit-xray-backbone.log 2>&1 &
      fi
      echo "started exit backbone xray pid=$! config=${cfg}"
    done
    while IFS= read -r gwcfg; do
      [ -n "$gwcfg" ] || continue
      [ -f "$gwcfg" ] || continue
      kill_ "xray run -c ${gwcfg}"
      xray run -c "$gwcfg" >>/tmp/exit-chain-gw.log 2>&1 &
      echo "started exit chain-gw xray pid=$! config=${gwcfg}"
    done < <(find /opt/vpn-manager/sidecars -path '*/chain-gw/config.json' 2>/dev/null || true)
  else
    /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
    start_bg rathole rathole -c "${RELAY_ETC}/rathole-client.toml"
    if [ -f "${RELAY_ETC}/fast.json" ]; then
      start_bg sing-box-wg sing-box run -c "${RELAY_ETC}/fast.json"
    fi
  fi
  hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >>/tmp/hy2.log 2>&1 &
  echo "started hy2 pid=$!"
  for _ in $(seq 1 45); do
    ss -ulnp 2>/dev/null | grep -qE ':443\s' && break
    sleep 1
  done
  if ! ss -ulnp 2>/dev/null | grep -qE ':443\s'; then
    echo "hysteria did not bind UDP :443; config and log:" >&2
    cat /opt/vpn-manager/test-hy2/config.yaml >&2 || true
    cat /tmp/hy2.log >&2 || true
    exit 1
  fi
  start_bg tuic sh -c 'sing-box run -c /opt/vpn-manager/test-tuic/config.json >>/tmp/tuic-server.log 2>&1'
  if [ -f /usr/local/etc/xray/e2e-config.json ]; then
    start_bg xray xray run -c /usr/local/etc/xray/e2e-config.json
  fi
  chmod +x /usr/local/lib/vpn-subs/exit-bundle-http.py 2>/dev/null || true
  VPN_SUBS_HTTP_BIND=0.0.0.0 start_bg subs-bundle python3 /usr/local/lib/vpn-subs/exit-bundle-http.py
  if [ -x /usr/local/sbin/vpn-fast-nat.sh ]; then
    /usr/local/sbin/vpn-fast-nat.sh || true
  fi
  /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
  exit 0
fi

echo "usage: e2e-relay-activate.sh entry|exit" >&2
exit 1