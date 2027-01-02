#!/usr/bin/env bash
# Starts relay stack without systemd (docker e2e).
set -euo pipefail
ROLE="${1:-}"
RELAY_ETC=/etc/vpn-relay
XRAY_BIN=/usr/local/bin/xray
if [ -x /usr/local/lib/vpn-manager/xray/26.11.9/xray ]; then
  XRAY_BIN=/usr/local/lib/vpn-manager/xray/26.11.9/xray
fi

start_bg() {
  local label="$1"
  shift
  "$@" &
  echo "started $label pid=$!"
}

kill_() {
  pkill -f "$1" 2>/dev/null || true
}

wait_pattern_gone() {
  local pattern="$1"
  local _
  for _ in $(seq 1 40); do
    pgrep -f "$pattern" >/dev/null || return 0
    sleep 0.25
  done
  pkill -9 -f "$pattern" 2>/dev/null || true
  sleep 0.2
  pgrep -f "$pattern" >/dev/null && return 1
  return 0
}

dump_entry_backbone_failure() {
  local cfg="$1"
  local dir="$2"
  echo "entry backbone xray pid=${backbone_pid:-?} alive=$(kill -0 "${backbone_pid:-0}" 2>/dev/null && echo yes || echo no)" >&2
  pgrep -af "xray run -c ${dir}/backbone.json" >&2 || true
  ss -lntupH >&2 || true
  echo "entry backbone log bytes=$(wc -c </tmp/entry-xray-backbone.log 2>/dev/null || echo missing)" >&2
  cat /tmp/entry-xray-backbone.log >&2 || true
  echo "rerunning entry backbone xray in foreground" >&2
  if [ -f "${dir}/backbone-active-routing.json" ]; then
    "$XRAY_BIN" run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone-foreground.log 2>&1 &
  else
    "$XRAY_BIN" run -c "$cfg" >>/tmp/entry-xray-backbone-foreground.log 2>&1 &
  fi
  local fg_pid=$!
  sleep 2
  kill "$fg_pid" 2>/dev/null || true
  cat /tmp/entry-xray-backbone-foreground.log >&2 || true
}

entry_backbone_port_conflict() {
  local cfg="$1"
  python3 - "$cfg" <<'PY'
import json, subprocess, sys
cfg = json.load(open(sys.argv[1]))
out = subprocess.check_output(["ss", "-lntuH"], text=True, stderr=subprocess.DEVNULL)
held = set()
for line in out.splitlines():
    parts = line.split()
    if len(parts) < 5:
        continue
    if parts[0] in ("tcp", "udp"):
        proto = parts[0]
        local = parts[4]
    else:
        proto = "udp" if parts[0].upper().startswith("UDP") else "tcp"
        local = parts[3]
    if local.startswith("["):
        port = local.rsplit("]:", 1)[-1]
    else:
        port = local.rsplit(":", 1)[-1]
    if port.isdigit():
        held.add((proto, int(port)))
conflicts = []
for ib in cfg.get("inbounds") or []:
    port = ib.get("port")
    if not isinstance(port, int):
        continue
    network = ((ib.get("settings") or {}).get("network") or "tcp")
    protos = ["tcp", "udp"] if network == "tcp,udp" else [network if network in ("tcp", "udp") else "tcp"]
    # dokodemo may be udp-only; vless/socks/tunnel are tcp
    if ib.get("protocol") != "dokodemo-door":
        protos = ["tcp"]
    for proto in protos:
        if (proto, port) in held:
            conflicts.append(f"{ib.get('tag')} {proto}/{port}")
if conflicts:
    print("entry backbone port already held: " + ", ".join(conflicts))
    sys.exit(1)
PY
}

stop_legacy_e2e_monolith_xray() {
  pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json" 2>/dev/null || true
  for _ in $(seq 1 40); do
    pgrep -f "xray run -c /usr/local/etc/xray/e2e-config.json" >/dev/null || break
    sleep 0.25
  done
}

docker_e2e_uses_monolith_xray() {
  [ -f /usr/local/etc/xray/e2e-config.json ] || return 1
  [ -f /opt/vpn-manager/test-vless-vision/config.json ] && return 1
  [ -f /opt/vpn-manager/test-xray-exit/config.json ] && return 1
  if find /opt/vpn-manager/sidecars -path '*/vless-vision/config.json' 2>/dev/null | grep -q .; then return 1; fi
  if find /opt/vpn-manager/sidecars -path '*/xray-exit/config.json' 2>/dev/null | grep -q .; then return 1; fi
  return 0
}

start_docker_e2e_vision_sidecars() {
  [ -x /docker/e2e-restart-sidecar-unit.sh ] || return 0
  stop_legacy_e2e_monolith_xray
  if [ -f /opt/vpn-manager/test-vless-vision/config.json ]; then
    /docker/e2e-restart-sidecar-unit.sh test-vless-vision.service
    record_unit_active_ts test-vless-vision.service
  fi
  if [ -f /opt/vpn-manager/test-xray-exit/config.json ]; then
    /docker/e2e-restart-sidecar-unit.sh test-xray-exit.service
    record_unit_active_ts test-xray-exit.service
  fi
  shopt -s nullglob
  for vision_cfg in /opt/vpn-manager/sidecars/p*/vless-vision/config.json; do
    pns=$(basename "$(dirname "$(dirname "$vision_cfg")")")
    /docker/e2e-restart-sidecar-unit.sh "test-vless-vision-${pns}.service"
    record_unit_active_ts "test-vless-vision-${pns}.service"
  done
  for xray_cfg in /opt/vpn-manager/sidecars/p*/xray-exit/config.json; do
    pns=$(basename "$(dirname "$(dirname "$xray_cfg")")")
    /docker/e2e-restart-sidecar-unit.sh "test-xray-exit-${pns}.service"
    record_unit_active_ts "test-xray-exit-${pns}.service"
  done
  shopt -u nullglob
}

tcp_port_held() {
  local port="$1"
  # TIME_WAIT and client sockets can use 51468 as a local port. Only a listener blocks xray.
  ss -tln 2>/dev/null | grep -qE ":${port}[[:space:]]"
}

wait_tcp_port_free() {
  local port="$1"
  for _ in $(seq 1 40); do
    tcp_port_held "$port" || return 0
    sleep 0.25
  done
  return 1
}

reserve_tcp_listen_port() {
  local port="$1"
  local cur
  cur=$(sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null || true)
  case ",${cur}," in
    *",${port},"*) return 0 ;;
  esac
  if [ -n "$cur" ]; then
    sysctl -w "net.ipv4.ip_local_reserved_ports=${cur},${port}" >/dev/null 2>&1 || true
  else
    sysctl -w "net.ipv4.ip_local_reserved_ports=${port}" >/dev/null 2>&1 || true
  fi
}

e2e_xray_tcp_ports() {
  python3 -c 'import json
cfg=json.load(open("/usr/local/etc/xray/e2e-config.json"))
for inbound in cfg.get("inbounds") or []:
    port=inbound.get("port")
    if isinstance(port, int):
        print(port)'
}

wait_e2e_xray_ports_free() {
  local port
  for _ in $(seq 1 40); do
    local held=0
    while IFS= read -r port; do
      [ -n "$port" ] || continue
      if tcp_port_held "$port"; then
        held=1
        break
      fi
    done < <(e2e_xray_tcp_ports)
    [ "$held" = 0 ] && return 0
    sleep 0.25
  done
  return 1
}

dump_e2e_xray_listeners() {
  local port
  while IFS= read -r port; do
    [ -n "$port" ] || continue
    ss -tanp 2>/dev/null | grep -E ":${port}[[:space:]]" >&2 || true
  done < <(e2e_xray_tcp_ports)
}

free_e2e_xray_listeners() {
  local port
  while IFS= read -r port; do
    [ -n "$port" ] || continue
    if tcp_port_held "$port"; then
      free_tcp_port "$port"
    fi
  done < <(e2e_xray_tcp_ports)
}

e2e_xray_ready() {
  pgrep -f "xray run -c /usr/local/etc/xray/e2e-config.json" >/dev/null || return 1
  local port
  while IFS= read -r port; do
    [ -n "$port" ] || continue
    if ss -tlnp 2>/dev/null | grep -qE ":${port}[[:space:]]"; then
      return 0
    fi
  done < <(python3 -c 'import json
cfg=json.load(open("/usr/local/etc/xray/e2e-config.json"))
for inbound in cfg.get("inbounds") or []:
    port=inbound.get("port")
    if isinstance(port, int):
        print(port)')
  return 1
}

free_tcp_port() {
  local port="$1"
  local pid cmd
  echo "tcp listeners on ${port}:" >&2
  ss -tlnp 2>/dev/null | grep -E ":${port}[[:space:]]" >&2 || true
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    cmd="$(tr '\0' ' ' <"/proc/${pid}/cmdline" 2>/dev/null || true)"
    echo "freeing ${port} pid=${pid} cmd=${cmd}" >&2
    kill "$pid" 2>/dev/null || true
  done < <(ss -tlnp 2>/dev/null | awk -v port=":${port}" '
    $0 ~ port {
      while (match($0, /pid=[0-9]+/)) {
        print substr($0, RSTART + 4, RLENGTH - 4)
        $0 = substr($0, RSTART + RLENGTH)
      }
    }
  ')
  sleep 0.3
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    kill -9 "$pid" 2>/dev/null || true
  done < <(ss -tlnp 2>/dev/null | awk -v port=":${port}" '
    $0 ~ port {
      while (match($0, /pid=[0-9]+/)) {
        print substr($0, RSTART + 4, RLENGTH - 4)
        $0 = substr($0, RSTART + RLENGTH)
      }
    }
  ')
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
  for legacy_unit_cfg in \
    "/opt/vpn-manager/test-hy2/config.yaml#test-hy2.service#/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2/config.yaml" \
    "/opt/vpn-manager/test-hy2-b/config.yaml#test-hy2-b.service#/usr/local/bin/hysteria server -c /opt/vpn-manager/test-hy2-b/config.yaml" \
    "/opt/vpn-manager/test-tuic/config.json#test-tuic.service#/usr/bin/sing-box run -c /opt/vpn-manager/test-tuic/config.json"; do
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

if [ "$ROLE" = entry ]; then
  pkill -x rathole 2>/dev/null || true
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "nginx:"
  kill_ "vpn-subs/server.py"
  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  if [ -x /usr/local/sbin/vpn-relay-fw.sh ]; then
    /usr/local/sbin/vpn-relay-fw.sh || true
  fi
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
  if ! find /opt/vpn-manager/sidecars -path '*/entry/hy2/config.yaml' 2>/dev/null | grep -q .; then
    pkill -f 'hysteria server -c /opt/vpn-manager/sidecars/.*/entry/' 2>/dev/null || true
  fi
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
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/hy2/config.yaml' -o -path '*/entry/hy2-b/config.yaml' 2>/dev/null || true)
  pkill -f 'sing-box run -c /opt/vpn-manager/sidecars/.*/entry/tuic/config.json' 2>/dev/null || true
  while IFS= read -r tuiccfg; do
    [ -n "$tuiccfg" ] || continue
    [ -f "$tuiccfg" ] || continue
    tuic_port="$(python3 -c 'import json,sys; cfg=json.load(open(sys.argv[1])); print(next((i.get("listen_port") for i in cfg.get("inbounds") or [] if i.get("type")=="tuic"), ""))' "$tuiccfg")"
    sing-box run -c "$tuiccfg" >>"/tmp/entry-tuic-$(basename "$(dirname "$(dirname "$tuiccfg")")").log" 2>&1 &
    echo "started entry tuic pid=$! config=${tuiccfg}"
    if [ -n "$tuic_port" ]; then
      for _ in $(seq 1 30); do
        ss -lunpH 2>/dev/null | grep -qE ":${tuic_port}\\b" && break
        sleep 1
      done
      if ! ss -lunpH 2>/dev/null | grep -qE ":${tuic_port}\\b"; then
        echo "entry tuic did not bind UDP :${tuic_port}" >&2
        tail -20 "/tmp/entry-tuic-$(basename "$(dirname "$(dirname "$tuiccfg")")").log" >&2 || true
        exit 1
      fi
    fi
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/tuic/config.json' 2>/dev/null || true)
  pkill -f 'sing-box run -c /opt/vpn-manager/sidecars/.*/entry/vless-vision/config.json' 2>/dev/null || true
  while IFS= read -r visioncfg; do
    [ -n "$visioncfg" ] || continue
    [ -f "$visioncfg" ] || continue
    vision_port="$(python3 -c 'import json,sys; cfg=json.load(open(sys.argv[1])); print(next((i.get("listen_port") for i in cfg.get("inbounds") or [] if i.get("type")=="vless"), ""))' "$visioncfg")"
    sing-box run -c "$visioncfg" >>"/tmp/entry-vision-$(basename "$(dirname "$(dirname "$visioncfg")")").log" 2>&1 &
    echo "started entry vision pid=$! config=${visioncfg}"
    if [ -n "$vision_port" ]; then
      for _ in $(seq 1 30); do
        ss -ltnpH 2>/dev/null | grep -qE ":${vision_port}\\b" && break
        sleep 1
      done
      if ! ss -ltnpH 2>/dev/null | grep -qE ":${vision_port}\\b"; then
        echo "entry vision did not bind TCP :${vision_port}" >&2
        tail -20 "/tmp/entry-vision-$(basename "$(dirname "$(dirname "$visioncfg")")").log" >&2 || true
        exit 1
      fi
    fi
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/vless-vision/config.json' 2>/dev/null || true)
  for cfg in /etc/vpn-relay/bb-*-entry/backbone.json; do
    [ -f "$cfg" ] || continue
    dir=$(dirname "$cfg")
    kill_ "xray run -c ${dir}/backbone.json"
    if ! wait_pattern_gone "xray run -c ${dir}/backbone.json"; then
      echo "entry backbone xray did not exit before restart for ${cfg}" >&2
      exit 1
    fi
    if ! entry_backbone_port_conflict "$cfg"; then
      ss -lntupH >&2 || true
      exit 1
    fi
    if [ -f "${dir}/backbone-active-routing.json" ]; then
      if ! "$XRAY_BIN" run -test -format json -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone.log 2>&1; then
        echo "xray run -test failed for entry ${cfg}" >&2
        tail -40 /tmp/entry-xray-backbone.log >&2 || true
        exit 1
      fi
      "$XRAY_BIN" run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone.log 2>&1 &
    else
      if ! "$XRAY_BIN" run -test -format json -c "$cfg" >>/tmp/entry-xray-backbone.log 2>&1; then
        echo "xray run -test failed for entry ${cfg}" >&2
        tail -40 /tmp/entry-xray-backbone.log >&2 || true
        exit 1
      fi
      "$XRAY_BIN" run -c "$cfg" >>/tmp/entry-xray-backbone.log 2>&1 &
    fi
    backbone_pid=$!
    echo "started entry backbone xray pid=${backbone_pid} config=${cfg}"
    for _ in $(seq 1 60); do
      pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null && break
      sleep 0.25
    done
    if ! kill -0 "$backbone_pid" 2>/dev/null; then
      echo "entry backbone xray failed to stay running for ${cfg}" >&2
      dump_entry_backbone_failure "$cfg" "$dir"
      exit 1
    fi
    chain_socks_port="$(python3 - "$dir" <<'PY'
import json, os, sys
entry_dir = sys.argv[1]
port = None
for name in ("backbone.json", "backbone-active-routing.json"):
    path = os.path.join(entry_dir, name)
    if not os.path.isfile(path):
        continue
    with open(path) as f:
        cfg = json.load(f)
    for ib in cfg.get("inbounds") or []:
        if ib.get("tag") == "chain-socks-in":
            port = ib.get("port")
if port is not None:
    print(port)
PY
)"
    if [ -n "$chain_socks_port" ]; then
      chain_socks_up=0
      for _ in $(seq 1 80); do
        if ss -ltnH 2>/dev/null | grep -qE ":${chain_socks_port}([[:space:]]|$)"; then
          chain_socks_up=1
          break
        fi
        if ! kill -0 "$backbone_pid" 2>/dev/null; then
          echo "entry backbone xray exited before chain socks :${chain_socks_port} bound" >&2
          dump_entry_backbone_failure "$cfg" "$dir"
          exit 1
        fi
        sleep 0.5
      done
      if [ "$chain_socks_up" != "1" ]; then
        echo "entry chain socks did not bind TCP :${chain_socks_port}" >&2
        dump_entry_backbone_failure "$cfg" "$dir"
        exit 1
      fi
    fi
  done
  while IFS= read -r xraycfg; do
    [ -n "$xraycfg" ] || continue
    [ -f "$xraycfg" ] || continue
    kill_ "xray run -c ${xraycfg}"
    "$XRAY_BIN" run -c "$xraycfg" >>"/tmp/entry-xray-$(basename "$(dirname "$(dirname "$xraycfg")")").log" 2>&1 &
    echo "started entry xray pid=$! config=${xraycfg}"
    for _ in $(seq 1 20); do
      pgrep -f "xray run -c ${xraycfg}" >/dev/null && break
      sleep 0.25
    done
    if ! pgrep -f "xray run -c ${xraycfg}" >/dev/null; then
      echo "entry xray failed to stay running for ${xraycfg}" >&2
      tail -20 "/tmp/entry-xray-$(basename "$(dirname "$(dirname "$xraycfg")")").log" >&2 || true
      exit 1
    fi
  done < <(find /opt/vpn-manager/sidecars -path '*/entry/xray/config.json' 2>/dev/null || true)
  record_unit_active_ts vpn-relay.service
  exit 0
fi

if [ "$ROLE" = "exit" ]; then
  reserve_tcp_listen_port 51468
  ensure_isolated_sidecar_unit_files
  kill_ "rathole -c ${RELAY_ETC}/rathole-client.toml"
  kill_ "sing-box run -c ${RELAY_ETC}/fast.json"
  kill_ "hysteria server"
  kill_ "sing-box run -c /opt/vpn-manager/test-tuic"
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
        "$XRAY_BIN" run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/exit-xray-backbone.log 2>&1 &
      else
        "$XRAY_BIN" run -c "$cfg" >>/tmp/exit-xray-backbone.log 2>&1 &
      fi
      echo "started exit backbone xray pid=$! config=${cfg}"
    done
    while IFS= read -r gwcfg; do
      [ -n "$gwcfg" ] || continue
      [ -f "$gwcfg" ] || continue
      kill_ "xray run -c ${gwcfg}"
      "$XRAY_BIN" run -c "$gwcfg" >>/tmp/exit-chain-gw.log 2>&1 &
      echo "started exit chain-gw xray pid=$! config=${gwcfg}"
      for _ in $(seq 1 30); do
        pgrep -f "xray run -c ${gwcfg}" >/dev/null && break
        sleep 0.2
      done
      if ! pgrep -f "xray run -c ${gwcfg}" >/dev/null; then
        echo "exit chain gateway failed to stay running for ${gwcfg}" >&2
        tail -40 /tmp/exit-chain-gw.log >&2 || true
        exit 1
      fi
    done < <(find /opt/vpn-manager/sidecars -path '*/chain-gw/config.json' 2>/dev/null || true)
  else
    pkill -x rathole 2>/dev/null || true
    for _ in $(seq 1 20); do
      pgrep -x rathole >/dev/null || break
      sleep 0.25
    done
    /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
    start_bg rathole rathole -c "${RELAY_ETC}/rathole-client.toml"
    if [ -f "${RELAY_ETC}/fast.json" ]; then
      start_bg sing-box-wg sing-box run -c "${RELAY_ETC}/fast.json"
    fi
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
    hysteria server -c "${hy2_cfg}" >>/tmp/hy2.log 2>&1 &
    echo "started isolated hy2 ${hy2_cfg} pid=$!"
    record_unit_active_ts "test-hy2-${pair_ns}.service"
  done
  shopt -u nullglob
  if [ "${isolated_hy2}" = 0 ]; then
    /usr/local/sbin/vpn-relay-reload-sidecars.sh 2>/dev/null || true
    if ! ss -ulnp 2>/dev/null | grep -qE ':443\s'; then
      hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >>/tmp/hy2.log 2>&1 &
      echo "started legacy hy2 pid=$!"
    fi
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
  else
    for pair_ns in /opt/vpn-manager/sidecars/p*; do
      [ -d "${pair_ns}" ] || continue
      pns=$(basename "${pair_ns}")
      if [ -x /docker/e2e-restart-sidecar-unit.sh ]; then
        /docker/e2e-restart-sidecar-unit.sh "test-hy2-${pns}.service" 2>/dev/null || true
        /docker/e2e-restart-sidecar-unit.sh "test-tuic-${pns}.service" 2>/dev/null || true
        if [ -f "${pair_ns}/hy2-b/config.yaml" ]; then
          /docker/e2e-restart-sidecar-unit.sh "test-hy2-b-${pns}.service" 2>/dev/null || true
        fi
      fi
    done
    if [ -f /opt/vpn-manager/test-hy2/config.yaml ]; then
      if [ -x /docker/e2e-restart-sidecar-unit.sh ]; then
        /docker/e2e-restart-sidecar-unit.sh test-hy2.service 2>/dev/null || true
        /docker/e2e-restart-sidecar-unit.sh test-hy2-b.service 2>/dev/null || true
      elif ! ss -ulnp 2>/dev/null | grep -qE ':443\s'; then
        hysteria server -c /opt/vpn-manager/test-hy2/config.yaml >>/tmp/hy2.log 2>&1 &
      fi
      for _ in $(seq 1 30); do
        ss -ulnp 2>/dev/null | grep -qE ':443\s' && break
        sleep 1
      done
    fi
    if [ -f /opt/vpn-manager/test-tuic/config.json ]; then
      start_bg tuic sh -c 'sing-box run -c /opt/vpn-manager/test-tuic/config.json >>/tmp/tuic-server.log 2>&1'
    fi
    record_unit_active_ts test-hy2.service
    record_unit_active_ts test-hy2-b.service
    record_unit_active_ts test-tuic.service
  fi
  if [ "${isolated_hy2}" = 0 ]; then
    start_bg tuic sh -c 'sing-box run -c /opt/vpn-manager/test-tuic/config.json >>/tmp/tuic-server.log 2>&1'
    record_unit_active_ts test-hy2.service
    record_unit_active_ts test-hy2-b.service
    record_unit_active_ts test-tuic.service
  fi
  if docker_e2e_uses_monolith_xray; then
    # Tiered early_terminate keeps exit backbone and chain-gw xray processes.
    # Killing every xray here drops the chain path after those units were started.
    if [ "$tiered_exit" = "1" ]; then
      pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json" 2>/dev/null || true
      for _ in $(seq 1 40); do
        pgrep -f "xray run -c /usr/local/etc/xray/e2e-config.json" >/dev/null || break
        sleep 0.25
      done
    else
      pkill -x xray 2>/dev/null || true
      for _ in $(seq 1 40); do
        pgrep -x xray >/dev/null || break
        sleep 0.25
      done
    fi
    e2e_xray_up=0
    for attempt in 1 2 3 4 5; do
      stop_legacy_e2e_monolith_xray
      free_e2e_xray_listeners
      if ! wait_e2e_xray_ports_free; then
        echo "e2e xray inbound ports still held before start" >&2
        dump_e2e_xray_listeners
        if [ "$tiered_exit" = "1" ]; then
          pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json" 2>/dev/null || true
        else
          pkill -x xray 2>/dev/null || true
        fi
        free_e2e_xray_listeners
        if [ "$attempt" -eq 5 ]; then exit 1; fi
        echo "retrying e2e xray start (attempt ${attempt})" >&2
        continue
      fi
      if tcp_port_held 51468; then
        if [ "$tiered_exit" = "1" ]; then
          pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json" 2>/dev/null || true
        else
          pkill -x xray 2>/dev/null || true
        fi
        free_tcp_port 51468
        if ! wait_tcp_port_free 51468; then
          echo "51468 still held before e2e xray start" >&2
          ss -tanp 2>/dev/null | grep -E ":51468[[:space:]]" >&2 || true
          free_tcp_port 51468
          if [ "$attempt" -eq 5 ]; then exit 1; fi
          echo "retrying e2e xray start (attempt ${attempt})" >&2
          continue
        fi
      fi
      if ! "$XRAY_BIN" run -test -format json -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log 2>&1; then
        echo "xray run -test failed for e2e-config.json" >&2
        tail -40 /tmp/e2e-monolith-xray.log >&2 || true
        if [ "$attempt" -eq 5 ]; then exit 1; fi
        echo "retrying e2e xray start (attempt ${attempt})" >&2
        continue
      fi
      "$XRAY_BIN" run -c /usr/local/etc/xray/e2e-config.json >>/tmp/e2e-monolith-xray.log 2>&1 &
      echo "started xray pid=$!"
      for _ in $(seq 1 20); do
        if e2e_xray_ready; then
          e2e_xray_up=1
          break
        fi
        sleep 0.5
      done
      if [ "$e2e_xray_up" = "1" ]; then
        break
      fi
      echo "retrying e2e xray start (attempt ${attempt})" >&2
      stop_legacy_e2e_monolith_xray
      free_e2e_xray_listeners
    done
    if [ "$e2e_xray_up" != "1" ]; then
      echo "xray failed to stay running after activate; recent log:" >&2
      ls -l /tmp/e2e-monolith-xray.log >&2 || true
      pgrep -af "xray run -c" >&2 || true
      dump_e2e_xray_listeners
      tail -40 /tmp/e2e-monolith-xray.log >&2 || true
      journalctl -u xray --no-pager -n 20 2>/dev/null || true
      echo "e2e xray 51468 sockets:" >&2
      ss -tanp 2>/dev/null | grep -E ":51468[[:space:]]" >&2 || true
      exit 1
    fi
    if [ "$tiered_exit" = "1" ]; then
      if ! pgrep -f "xray run -c /etc/vpn-relay/bb-" >/dev/null; then
        echo "exit backbone xray died while restarting e2e xray" >&2
        exit 1
      fi
      if find /opt/vpn-manager/sidecars -path '*/chain-gw/config.json' 2>/dev/null | grep -q .; then
        if ! pgrep -f "chain-gw/config.json" >/dev/null; then
          echo "exit chain gateway died while restarting e2e xray" >&2
          exit 1
        fi
      fi
    fi
  else
    start_docker_e2e_vision_sidecars
  fi
  chmod +x /usr/local/lib/vpn-subs/exit-bundle-http.py 2>/dev/null || true
  VPN_SUBS_HTTP_BIND=0.0.0.0 start_bg subs-bundle python3 /usr/local/lib/vpn-subs/exit-bundle-http.py
  if [ -x /usr/local/sbin/vpn-fast-nat.sh ]; then
    /usr/local/sbin/vpn-fast-nat.sh || true
  fi
  /usr/local/bin/vpn-subs-build-exit 2>/dev/null || true
  record_unit_active_ts vpn-relay.service
  record_unit_active_ts vpn-backbone-watch.service
  exit 0
fi

echo "usage: e2e-relay-activate.sh entry|exit" >&2
exit 1