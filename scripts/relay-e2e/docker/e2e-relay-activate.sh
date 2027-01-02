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

record_unit_active_ts() {
  local unit="$1"
  mkdir -p /var/lib/vpn-e2e/unit-ts
  date -Iseconds > "/var/lib/vpn-e2e/unit-ts/${unit}"
}

# Match prod: sidecar stamp bootstrap fingerprints include unit files under /etc/systemd/system.
ensure_isolated_sidecar_unit_files() {
  mkdir -p /etc/systemd/system
  shopt -s nullglob
  for hy2_cfg in /opt/vpn-manager/sidecars/*/hy2/config.yaml; do
    pair_ns=$(basename "$(dirname "$(dirname "$hy2_cfg")")")
    unit="test-hy2-${pair_ns}.service"
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e Hysteria2 ${pair_ns}
[Service]
Type=simple
ExecStart=/usr/local/bin/hysteria server -c ${hy2_cfg}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  for cfg in /opt/vpn-manager/sidecars/*/hy2-b/config.yaml; do
    pair_ns=$(basename "$(dirname "$(dirname "$cfg")")")
    unit="test-hy2-b-${pair_ns}.service"
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e Hysteria2-B ${pair_ns}
[Service]
Type=simple
ExecStart=/usr/local/bin/hysteria server -c ${cfg}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  for tuic_cfg in /opt/vpn-manager/sidecars/*/tuic/config.json; do
    pair_ns=$(basename "$(dirname "$(dirname "$tuic_cfg")")")
    unit="test-tuic-${pair_ns}.service"
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e TUIC ${pair_ns}
[Service]
Type=simple
ExecStart=/usr/bin/sing-box run -c ${tuic_cfg}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  for vision_cfg in /opt/vpn-manager/sidecars/*/vless-vision/config.json; do
    pair_ns=$(basename "$(dirname "$(dirname "$vision_cfg")")")
    unit="test-vless-vision-${pair_ns}.service"
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e VLESS vision ${pair_ns}
[Service]
Type=simple
ExecStart=/usr/bin/sing-box run -c ${vision_cfg}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  for legacy_unit_cfg in \
    "/opt/vpn-manager/test-hy2/config.yaml#test-hy2.service#/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml" \
    "/opt/vpn-manager/test-hy2-b/config.yaml#test-hy2-b.service#/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2-b/config.yaml" \
    "/opt/vpn-manager/test-tuic/config.json#test-tuic.service#/usr/bin/sing-box run -c /opt/vpn-manager/test-tuic/config.json" \
    "/opt/vpn-manager/test-vless-vision/config.json#test-vless-vision.service#/usr/bin/sing-box run -c /opt/vpn-manager/test-vless-vision/config.json"; do
    IFS='#' read -r cfg unit exec_line <<<"$legacy_unit_cfg"
    [ -f "$cfg" ] || continue
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e legacy ${unit}
[Service]
Type=simple
ExecStart=${exec_line}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  shopt -u nullglob
}

ensure_relay_backbone_unit_files() {
  mkdir -p /etc/systemd/system
  shopt -s nullglob
  for pair_dir in /opt/vpn-manager/sidecars/p*; do
    [ -d "$pair_dir" ] || continue
    pns=$(basename "$pair_dir")
    for role_suffix in entry exit; do
      unit="vpn-relay-${pns}-${role_suffix}.service"
      f="/etc/systemd/system/${unit}"
      [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e relay ${role_suffix} ${pns}
[Service]
Type=simple
ExecStart=/docker/e2e-relay-activate.sh ${role_suffix}
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
    done
  done
  for bb_entry in /var/lib/vpn-backbone/bb-*-entry; do
    bbns=$(basename "$bb_entry")
    bbns="${bbns%-entry}"
    unit="vpn-backbone-watch-${bbns}.service"
    f="/etc/systemd/system/${unit}"
    [ -f "$f" ] || cat >"$f" <<UNIT_EOF
[Unit]
Description=vpn-manager e2e backbone watch ${bbns}
[Service]
Type=simple
ExecStart=/usr/local/sbin/vpn-backbone-watch.sh
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT_EOF
  done
  shopt -u nullglob
}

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

if [ "$ROLE" = entry ]; then
  ensure_isolated_sidecar_unit_files
  ensure_relay_backbone_unit_files
  pkill -x rathole 2>/dev/null || true
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "nginx:"
  kill_ "vpn-subs/server.py"
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  if [ -x /usr/local/sbin/vpn-relay-fw.sh ]; then
    /usr/local/sbin/vpn-relay-fw.sh || true
  fi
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
  if ! nginx -s reload 2>/dev/null; then
    nginx
  fi
  for _ in $(seq 1 30); do
    ss -tln 2>/dev/null | grep -qE ':8443\s' && break
    sleep 1
  done
  if ! ss -tln 2>/dev/null | grep -qE ':8443\s'; then
    echo "entry nginx did not bind :8443 after start" >&2
    tail -20 /var/log/nginx/error.log 2>/dev/null >&2 || true
    exit 1
  fi
  record_unit_active_ts vpn-relay.service
  shopt -s nullglob
  for uf in /etc/systemd/system/vpn-relay-p*-entry.service; do
    record_unit_active_ts "$(basename "$uf")"
  done
  shopt -u nullglob
  exit 0
fi

if [ "$ROLE" = "exit" ]; then
  ensure_isolated_sidecar_unit_files
  ensure_relay_backbone_unit_files
  kill_ "rathole -c ${RELAY_ETC}/rathole-client.toml"
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "hysteria server"
  kill_ "sing-box run -c /opt/vpn-manager/test-tuic"
  pkill -f 'sing-box run -c /opt/vpn-manager' 2>/dev/null || true
  kill_ "xray run -c /usr/local/etc/xray/e2e-config.json"
  pkill -x xray 2>/dev/null || true
  for _ in $(seq 1 40); do
    pgrep -x xray >/dev/null || break
    sleep 0.25
  done
  for _ in $(seq 1 40); do
    ss -tlnp 2>/dev/null | grep -qE ':42801\s' || break
    pkill -x xray 2>/dev/null || true
    sleep 0.25
  done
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
  VISION_CFG="$(sidecar_cfg vless-vision json "")"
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
  pkill -x rathole 2>/dev/null || true
  for _ in $(seq 1 20); do
    pgrep -x rathole >/dev/null || break
    sleep 0.25
  done
  start_bg rathole rathole -c "${RELAY_ETC}/rathole-client.toml"
  if [ -f "${RELAY_ETC}/fast.json" ]; then
    start_bg sing-box-wg sing-box run -c "${RELAY_ETC}/fast.json"
  fi
  isolated_hy2=0
  shopt -s nullglob
  for hy2_cfg in /opt/vpn-manager/sidecars/*/hy2/config.yaml; do
    isolated_hy2=1
    pair_ns=$(basename "$(dirname "$(dirname "$hy2_cfg")")")
    hy2_dir="${hy2_cfg%/config.yaml}"
    if [ ! -f "${hy2_dir}/tls.crt" ]; then
      openssl req -x509 -nodes -newkey rsa:2048 \
        -keyout "${hy2_dir}/tls.key" \
        -out "${hy2_dir}/tls.crt" \
        -days 1 -subj "/CN=relay" 2>/dev/null
    fi
    if ! grep -q '^tls:' "${hy2_cfg}"; then
      printf '\ntls:\n  cert: %s/tls.crt\n  key: %s/tls.key\n' "${hy2_dir}" "${hy2_dir}" >> "${hy2_cfg}"
    fi
    listen_port="$(awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' "$hy2_cfg" 2>/dev/null)"
    listen_port="${listen_port:-443}"
    if ! ss -ulnp 2>/dev/null | grep -qE ":${listen_port}([[:space:]]|$)"; then
      hysteria server -c "${hy2_cfg}" >>/tmp/hy2.log 2>&1 &
      echo "started isolated hy2 ${hy2_cfg} pid=$! (listen ${listen_port})"
      record_unit_active_ts "test-hy2-${pair_ns}.service"
    fi
  done
  shopt -u nullglob
  if [ "${isolated_hy2}" = 0 ]; then
    for s in /usr/local/sbin/vpn-relay-reload-sidecars-*.sh; do
      if [ -x "$s" ]; then
        "$s" 2>/dev/null || true
        break
      fi
    done
    /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
    HY2_CFG="$(sidecar_cfg hy2 yaml /opt/vpn-manager/test-hy2/config.yaml)"
    HY2_LISTEN_PORT="$(grep -E '^listen:' "$HY2_CFG" 2>/dev/null | head -1 | sed -E 's/^listen:[[:space:]]*:?([0-9]+).*/\1/')"
    HY2_LISTEN_PORT="${HY2_LISTEN_PORT:-443}"
    if ! ss -ulnp 2>/dev/null | grep -qE ":${HY2_LISTEN_PORT}\\s"; then
      hysteria server -c "$HY2_CFG" >>/tmp/hy2.log 2>&1 &
      echo "started legacy hy2 pid=$! (listen ${HY2_LISTEN_PORT})"
    fi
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
  else
    for tuic_cfg in /opt/vpn-manager/sidecars/*/tuic/config.json; do
      [ -f "$tuic_cfg" ] || continue
      pair_ns=$(basename "$(dirname "$(dirname "$tuic_cfg")")")
      if ! pgrep -f "$tuic_cfg" >/dev/null 2>&1; then
        start_bg "tuic-${pair_ns}" sh -c "sing-box run -c ${tuic_cfg} >>/tmp/tuic-server.log 2>&1"
        record_unit_active_ts "test-tuic-${pair_ns}.service"
      fi
    done
    if [ -n "$VISION_CFG" ]; then
      pkill -f "sing-box run -c ${VISION_CFG}" 2>/dev/null || true
      sleep 0.3
      start_bg vision-sni443 sh -c "sing-box run -c ${VISION_CFG} >>/tmp/vision-sni443.log 2>&1"
      record_unit_active_ts "test-vless-vision-$(basename "$(dirname "$(dirname "$VISION_CFG")")").service"
    fi
  fi
  if [ "${isolated_hy2}" = 0 ]; then
    TUIC_CFG="$(sidecar_cfg tuic json /opt/vpn-manager/test-tuic/config.json)"
    start_bg tuic sh -c "sing-box run -c ${TUIC_CFG} >>/tmp/tuic-server.log 2>&1"
    if [ -n "$VISION_CFG" ]; then
      start_bg vision-sni443 sh -c "sing-box run -c ${VISION_CFG} >>/tmp/vision-sni443.log 2>&1"
    fi
    record_unit_active_ts test-hy2.service
    record_unit_active_ts test-hy2-b.service
    record_unit_active_ts test-tuic.service
  fi
  if [ -f /usr/local/etc/xray/e2e-config.json ]; then
    pkill -x xray 2>/dev/null || true
    for _ in $(seq 1 40); do
      pgrep -x xray >/dev/null || break
      sleep 0.25
    done
    start_bg xray xray run -c /usr/local/etc/xray/e2e-config.json
    for _ in $(seq 1 45); do
      pgrep -x xray >/dev/null && ss -tlnp 2>/dev/null | grep -qE ':42801\s' && break
      sleep 1
    done
    if ! pgrep -x xray >/dev/null; then
      echo "xray failed to stay running after activate; recent log:" >&2
      journalctl -u xray --no-pager -n 20 2>/dev/null || true
      exit 1
    fi
  fi
  chmod +x /usr/local/lib/vpn-subs/exit-bundle-http.py 2>/dev/null || true
  VPN_SUBS_HTTP_BIND=0.0.0.0 start_bg subs-bundle python3 /usr/local/lib/vpn-subs/exit-bundle-http.py
  if [ -x /usr/local/sbin/vpn-fast-nat.sh ]; then
    /usr/local/sbin/vpn-fast-nat.sh || true
  fi
  /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
  pkill -f 'stub-marker-http.py EXIT_FOREIGN_MARKER' 2>/dev/null || true
  python3 /docker/stub-marker-http.py EXIT_FOREIGN_MARKER 18881 0.0.0.0 >>/tmp/exit-marker.log 2>&1 &
  for hy2_cfg in /opt/vpn-manager/sidecars/*/hy2/config.yaml; do
    [ -f "$hy2_cfg" ] || continue
    pair_ns=$(basename "$(dirname "$(dirname "$hy2_cfg")")")
    listen_port="$(awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' "$hy2_cfg" 2>/dev/null)"
    listen_port="${listen_port:-443}"
    if ! ss -ulnp 2>/dev/null | grep -qE ":${listen_port}([[:space:]]|$)"; then
      if [ -x /docker/e2e-restart-sidecar-unit.sh ]; then
        /docker/e2e-restart-sidecar-unit.sh "test-hy2-${pair_ns}.service" 2>/dev/null || true
      else
        hysteria server -c "$hy2_cfg" >>/tmp/hy2.log 2>&1 &
        record_unit_active_ts "test-hy2-${pair_ns}.service"
      fi
    fi
  done
  record_unit_active_ts vpn-relay.service
  record_unit_active_ts vpn-backbone-watch.service
  shopt -s nullglob
  for uf in /etc/systemd/system/vpn-relay-p*-exit.service /etc/systemd/system/vpn-backbone-watch-*.service; do
    [ -f "$uf" ] || continue
    record_unit_active_ts "$(basename "$uf")"
  done
  shopt -u nullglob
  exit 0
fi

echo "usage: e2e-relay-activate.sh entry|exit" >&2
exit 1