#!/usr/bin/env bash
# Restarts one sidecar unit in docker e2e (legacy or isolated per-pair names).
set -euo pipefail
unit="${1:?unit}"
XRAY_BIN=/usr/local/bin/xray
if [ -x /usr/local/lib/vpn-manager/xray/26.11.9/xray ]; then
  XRAY_BIN=/usr/local/lib/vpn-manager/xray/26.11.9/xray
fi
mkdir -p /var/lib/vpn-e2e/unit-ts
tsfile="/var/lib/vpn-e2e/unit-ts/${unit}"
kill_() { pkill -f "$1" 2>/dev/null || true; }

stop_entry_backbone_xray_in_dir() {
  local dir="$1"
  kill_ "xray run -c ${dir}/backbone.json"
  for _ in $(seq 1 40); do
    pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null || return 0
    sleep 0.25
  done
  pkill -9 -f "xray run -c ${dir}/backbone.json" 2>/dev/null || true
  for _ in $(seq 1 20); do
    pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null || return 0
    sleep 0.25
  done
  return 1
}

# After early_terminate backbone reload, fwd-* dokodemo listeners for terminated protocols
# must drop before entry terminators bind the same public ports (prod: xray config + unit restart).
public_port_is_listening() {
  local port="$1"
  local proto="${2:-tcp}"
  local ss_args="-ltnH"
  [ "$proto" = "udp" ] && ss_args="-lunH"
  ss $ss_args 2>/dev/null | grep -qE ":${port}([[:space:]]|$)"
}

public_port_holder() {
  local port="$1"
  local proto="${2:-tcp}"
  ss -lntupH 2>/dev/null | python3 -c 'import sys
port, proto = sys.argv[1], sys.argv[2]
want = "udp" if proto == "udp" else "tcp"
for line in sys.stdin:
    parts = line.split()
    if not parts:
        continue
    kind = parts[0].lower()
    if want == "udp" and not kind.startswith("udp"):
        continue
    if want == "tcp" and not kind.startswith("tcp"):
        continue
    local = parts[4] if kind in ("tcp", "udp") and len(parts) > 4 else parts[3] if len(parts) > 3 else ""
    got = local.rsplit(":", 1)[-1]
    if got != port:
        continue
    print(line.strip())
    break
' "$port" "$proto" 2>/dev/null || true
}

wait_public_port_released() {
  local port="$1"
  local proto="${2:-tcp}"
  local attempt holder
  [ -z "$port" ] && return 0
  for attempt in 1 2; do
    for _ in $(seq 1 48); do
      public_port_is_listening "$port" "$proto" || return 0
      sleep 0.25
    done
    holder="$(public_port_holder "$port" "$proto")"
    if [ "$attempt" = 1 ] && printf '%s' "$holder" | grep -q rathole; then
      # Docker exit_only forwards those public ports with rathole-server. Early
      # terminate drops the matching fwd-* from backbone xray; rathole is the
      # remaining holder and must release the port before the terminator binds.
      pkill -x rathole 2>/dev/null || true
      for _ in $(seq 1 25); do
        pgrep -x rathole >/dev/null || break
        sleep 0.2
      done
      continue
    fi
    if [ "$attempt" = 1 ] && printf '%s' "$holder" | grep -qi xray; then
      # Stale entry backbone xray can keep terminated fwd-* binds after reload.
      for dir in /etc/vpn-relay/bb-*-entry; do
        [ -d "$dir" ] || continue
        stop_entry_backbone_xray_in_dir "$dir" || true
        bb_ns="$(basename "$dir")"
        bb_ns="${bb_ns%-entry}"
        restart_entry_backbone_xray_unit "vpn-backbone-${bb_ns}.service" || true
      done
      if command -v fuser >/dev/null 2>&1; then
        fuser -k "${port}/${proto}" 2>/dev/null || true
      fi
      continue
    fi
    echo "public :${port}/${proto} still held before entry sidecar bind${holder:+: $holder}" >&2
    return 1
  done
  return 1
}

stop_legacy_e2e_monolith_xray() {
  pkill -f "xray run -c /usr/local/etc/xray/e2e-config.json" 2>/dev/null || true
  for _ in $(seq 1 40); do
    pgrep -f "xray run -c /usr/local/etc/xray/e2e-config.json" >/dev/null || break
    sleep 0.25
  done
}

restart_vision_singbox_cfg() {
  local cfg="$1"
  stop_legacy_e2e_monolith_xray
  restart_singbox_cfg "$cfg"
}

restart_hy2_cfg() {
  local cfg="$1"
  local listen_port=""
  if [ -f "$cfg" ]; then
    listen_port=$(awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' "$cfg")
  fi
  kill_ "hysteria server -c ${cfg%/*}"
  kill_ "$cfg"
  sleep 0.5
  pkill -9 -f "$cfg" 2>/dev/null || true
  for _try in $(seq 1 25); do
    pgrep -f "$cfg" >/dev/null || break
    sleep 0.2
  done
  if [ -n "$listen_port" ] && command -v fuser >/dev/null 2>&1; then
    fuser -k "${listen_port}/udp" 2>/dev/null || true
    for _try in $(seq 1 15); do
      ss -lunH 2>/dev/null | grep -qE ":${listen_port}([[:space:]]|$)" || break
      sleep 0.2
    done
  fi
  if [ ! -f "$cfg" ]; then return 0; fi
  if [ -n "$listen_port" ]; then
    wait_public_port_released "$listen_port" udp || return 1
  fi
  hysteria server -c "$cfg" >>/tmp/hy2.log 2>&1 &
  for _try in $(seq 1 30); do
    pgrep -f "$cfg" >/dev/null || { sleep 0.2; continue; }
    if [ -z "$listen_port" ]; then return 0; fi
    if ss -lunH 2>/dev/null | grep -qE ":${listen_port}([[:space:]]|$)"; then return 0; fi
    sleep 0.2
  done
  echo "hy2 restart failed to bind UDP :${listen_port:-?} for $cfg" >&2
  tail -20 /tmp/hy2.log 2>/dev/null >&2 || true
  return 1
}

ensure_tuic_tls_in_dir() {
  local dir="$1"
  if [ -f "$dir/tuic.crt" ]; then return 0; fi
  openssl req -x509 -nodes -newkey rsa:2048 \
    -keyout "$dir/tuic.key" \
    -out "$dir/tuic.crt" \
    -days 1 -subj "/CN=relay-tuic" 2>/dev/null
}

singbox_vless_listen_port() {
  local cfg="$1"
  python3 -c 'import json,sys
cfg=json.load(open(sys.argv[1]))
ibs=[i for i in cfg.get("inbounds") or [] if i.get("type")=="vless"]
print(ibs[0].get("listen_port","") if ibs else "")' "$cfg" 2>/dev/null || true
}

dump_entry_vision_failure() {
  local cfg="$1"
  local log_tag="$2"
  local log="/tmp/entry-vision-${log_tag}.log"
  echo "entry vision log ${log} bytes=$(wc -c <"$log" 2>/dev/null || echo missing)" >&2
  cat "$log" >&2 || true
  ss -lntupH 2>/dev/null >&2 || true
  pgrep -ax rathole >&2 || true
  pgrep -af "$cfg" >&2 || true
}

wait_singbox_vless_tcp_listen() {
  local cfg="$1"
  local port log_tag
  port="$(singbox_vless_listen_port "$cfg")"
  log_tag="$(basename "$(dirname "$(dirname "$cfg")")")"
  for _try in $(seq 1 60); do
    if ! kill -0 "${vision_pid:-0}" 2>/dev/null; then
      echo "sing-box exited before listen check for $cfg" >&2
      dump_entry_vision_failure "$cfg" "$log_tag"
      return 1
    fi
    if [ -z "$port" ]; then return 0; fi
    if ss -ltnH 2>/dev/null | grep -qE ":${port}([[:space:]]|$)"; then return 0; fi
    sleep 0.5
  done
  echo "sing-box did not bind TCP :${port} for $cfg" >&2
  dump_entry_vision_failure "$cfg" "$log_tag"
  return 1
}

singbox_tuic_udp_port() {
  local cfg="$1"
  python3 -c 'import json,sys
cfg=json.load(open(sys.argv[1]))
print(next((i.get("listen_port") for i in cfg.get("inbounds") or [] if i.get("type")=="tuic"), ""))' "$cfg" 2>/dev/null || true
}

restart_singbox_cfg() {
  local cfg="$1"
  local tuic_port=""
  ensure_tuic_tls_in_dir "${cfg%/*}"
  kill_ "sing-box run -c ${cfg}"
  if [[ "$cfg" == *"/entry/tuic/"* ]]; then
    tuic_port="$(singbox_tuic_udp_port "$cfg")"
    [ -n "$tuic_port" ] && wait_public_port_released "$tuic_port" udp || return 1
  fi
  sing-box run -c "$cfg" >>/tmp/tuic-server.log 2>&1 &
  for _try in $(seq 1 30); do
    pgrep -f "sing-box run -c $cfg" >/dev/null && return 0
    sleep 0.2
  done
  echo "sing-box failed to stay running for $cfg" >&2
  tail -30 /tmp/tuic-server.log 2>/dev/null >&2 || true
  return 1
}

restart_entry_vless_vision_cfg() {
  local cfg="$1"
  local log_tag port
  log_tag="$(basename "$(dirname "$(dirname "$cfg")")")"
  port="$(singbox_vless_listen_port "$cfg")"
  kill_ "sing-box run -c ${cfg}"
  kill_ "$cfg"
  for _ in $(seq 1 25); do
    pgrep -f "$cfg" >/dev/null || break
    sleep 0.2
  done
  if [ -n "$port" ] && command -v fuser >/dev/null 2>&1; then
    fuser -k "${port}/tcp" 2>/dev/null || true
    for _ in $(seq 1 15); do
      ss -ltnH 2>/dev/null | grep -qE ":${port}\\b" || break
      sleep 0.2
    done
  fi
  : >"/tmp/entry-vision-${log_tag}.log"
  if ! /usr/local/bin/sing-box check -c "$cfg" >>"/tmp/entry-vision-${log_tag}.log" 2>&1; then
    echo "sing-box check failed for $cfg" >&2
    dump_entry_vision_failure "$cfg" "$log_tag"
    return 1
  fi
  if [ -n "$port" ]; then
    wait_public_port_released "$port" tcp || return 1
  fi
  /usr/local/bin/sing-box run -c "$cfg" >>"/tmp/entry-vision-${log_tag}.log" 2>&1 &
  vision_pid=$!
  wait_singbox_vless_tcp_listen "$cfg"
}

restart_caddy_cfg() {
  local cfg="$1"
  kill_ "caddy run"
  kill_ "${cfg}"
  if [ -f "$cfg" ] && command -v caddy >/dev/null 2>&1; then
    caddy run --config "$cfg" >>/tmp/caddy.log 2>&1 &
  elif [ -f "$cfg" ]; then
    # Docker e2e image has no caddy; hold a process so is-active reflects a live sidecar.
    python3 -c 'import sys,time; time.sleep(10**9)' "$cfg" >>/tmp/selfsteal-stub.log 2>&1 &
  fi
}

restart_entry_backbone_xray_unit() {
  local unit="$1"
  local bb_ns="${unit#vpn-backbone-}"
  bb_ns="${bb_ns%.service}"
  local dir="/etc/vpn-relay/${bb_ns}-entry"
  local cfg="${dir}/backbone.json"
  if [ ! -f "$cfg" ]; then return 0; fi
  stop_entry_backbone_xray_in_dir "$dir"
  if [ -f "${dir}/backbone-active-routing.json" ]; then
    if ! "$XRAY_BIN" run -test -format json -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone.log 2>&1; then
      echo "xray run -test failed for entry ${cfg}" >&2
      tail -40 /tmp/entry-xray-backbone.log 2>/dev/null >&2 || true
      return 1
    fi
    "$XRAY_BIN" run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/entry-xray-backbone.log 2>&1 &
  else
    if ! "$XRAY_BIN" run -test -format json -c "$cfg" >>/tmp/entry-xray-backbone.log 2>&1; then
      echo "xray run -test failed for entry ${cfg}" >&2
      tail -40 /tmp/entry-xray-backbone.log 2>/dev/null >&2 || true
      return 1
    fi
    "$XRAY_BIN" run -c "$cfg" >>/tmp/entry-xray-backbone.log 2>&1 &
  fi
  for _try in $(seq 1 60); do
    pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null && break
    sleep 0.25
  done
  if ! pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null; then
    echo "entry backbone xray failed to stay running for ${cfg}" >&2
    tail -40 /tmp/entry-xray-backbone.log 2>/dev/null >&2 || true
    return 1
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
  if [ -z "$chain_socks_port" ]; then return 0; fi
  for _try in $(seq 1 80); do
    if ss -ltnH 2>/dev/null | grep -qE ":${chain_socks_port}([[:space:]]|$)"; then
      return 0
    fi
    if ! pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null; then
      echo "entry backbone xray exited before chain socks :${chain_socks_port} bound" >&2
      tail -40 /tmp/entry-xray-backbone.log 2>/dev/null >&2 || true
      return 1
    fi
    sleep 0.5
  done
  echo "entry chain socks did not bind TCP :${chain_socks_port}" >&2
  tail -40 /tmp/entry-xray-backbone.log 2>/dev/null >&2 || true
  return 1
}

restart_exit_backbone_xray_unit() {
  local unit="$1"
  local bb_ns="${unit#vpn-backbone-xray-exit-}"
  bb_ns="${bb_ns%.service}"
  local dir="/etc/vpn-relay/${bb_ns}-exit"
  local cfg="${dir}/backbone.json"
  if [ ! -f "$cfg" ]; then return 0; fi
  kill_ "xray run -c ${dir}/backbone.json"
  if [ -f "${dir}/backbone-active-routing.json" ]; then
    if ! "$XRAY_BIN" run -test -format json -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/exit-xray-backbone.log 2>&1; then
      echo "xray run -test failed for ${cfg}" >&2
      tail -40 /tmp/exit-xray-backbone.log 2>/dev/null >&2 || true
      return 1
    fi
    "$XRAY_BIN" run -c "$cfg" -c "${dir}/backbone-active-routing.json" >>/tmp/exit-xray-backbone.log 2>&1 &
  else
    if ! "$XRAY_BIN" run -test -format json -c "$cfg" >>/tmp/exit-xray-backbone.log 2>&1; then
      echo "xray run -test failed for ${cfg}" >&2
      tail -40 /tmp/exit-xray-backbone.log 2>/dev/null >&2 || true
      return 1
    fi
    "$XRAY_BIN" run -c "$cfg" >>/tmp/exit-xray-backbone.log 2>&1 &
  fi
  for _try in $(seq 1 30); do
    pgrep -f "xray run -c ${dir}/backbone.json" >/dev/null && return 0
    sleep 0.2
  done
  echo "exit backbone xray failed to stay running for ${cfg}" >&2
  tail -40 /tmp/exit-xray-backbone.log 2>/dev/null >&2 || true
  return 1
}

restart_xray_cfg() {
  local cfg="$1"
  local pair_dir="${cfg%/xray-exit/config.json}"
  if [ -d "${pair_dir}/tuic" ]; then
    ensure_tuic_tls_in_dir "${pair_dir}/tuic"
  elif [ -d /opt/vpn-manager/test-xray-exit ]; then
    ensure_tuic_tls_in_dir /opt/vpn-manager/test-tuic
  fi
  kill_ "xray run -c ${cfg%/*}"
  pkill -f "run -c $cfg" 2>/dev/null || true
  for _try in $(seq 1 25); do
    pgrep -f "run -c $cfg" >/dev/null || break
    sleep 0.2
  done
  if [ ! -f "$cfg" ]; then return 0; fi
  if ! "$XRAY_BIN" run -test -format json -c "$cfg" >>/tmp/xray-exit.log 2>&1; then
    echo "xray run -test failed for $cfg" >&2
    tail -40 /tmp/xray-exit.log 2>/dev/null >&2 || true
    return 1
  fi
  "$XRAY_BIN" run -c "$cfg" >>/tmp/xray-exit.log 2>&1 &
  for _try in $(seq 1 30); do
    pgrep -f "run -c $cfg" >/dev/null && return 0
    sleep 0.2
  done
  echo "xray failed to stay running for $cfg" >&2
  tail -40 /tmp/xray-exit.log 2>/dev/null >&2 || true
  return 1
}

# Isolated units: test-<slot>-p<id>.service (matches resolveIsolatedPaths naming).
case "$unit" in
  test-hy2-p*.service)
    pair_ns="${unit#test-hy2-}"
    pair_ns="${pair_ns%.service}"
    restart_hy2_cfg "/opt/vpn-manager/sidecars/${pair_ns}/hy2/config.yaml"
    ;;
  test-hy2-b-p*.service)
    pair_ns="${unit#test-hy2-b-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/hy2-b/config.yaml"
    if [ -f "$cfg" ]; then restart_hy2_cfg "$cfg"; fi
    ;;
  test-tuic-p*.service)
    pair_ns="${unit#test-tuic-}"
    pair_ns="${pair_ns%.service}"
    restart_singbox_cfg "/opt/vpn-manager/sidecars/${pair_ns}/tuic/config.json"
    ;;
  test-vless-vision-p*.service)
    pair_ns="${unit#test-vless-vision-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/vless-vision/config.json"
    if [ -f "$cfg" ]; then restart_vision_singbox_cfg "$cfg"; fi
    ;;
  test-selfsteal-caddy-p*.service)
    pair_ns="${unit#test-selfsteal-caddy-}"
    pair_ns="${pair_ns%.service}"
    restart_caddy_cfg "/opt/vpn-manager/sidecars/${pair_ns}/selfsteal/Caddyfile"
    ;;
  test-xray-exit-p*.service)
    pair_ns="${unit#test-xray-exit-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/xray-exit/config.json"
    if [ -f "$cfg" ]; then restart_xray_cfg "$cfg"; fi
    ;;
  test-hy2.service)
    restart_hy2_cfg "/opt/vpn-manager/test-hy2/config.yaml"
    ;;
  test-hy2-b.service)
    if [ -f /opt/vpn-manager/test-hy2-b/config.yaml ]; then
      restart_hy2_cfg /opt/vpn-manager/test-hy2-b/config.yaml
    fi
    ;;
  test-tuic.service)
    restart_singbox_cfg /opt/vpn-manager/test-tuic/config.json
    ;;
  test-vless-vision.service)
    if [ -f /opt/vpn-manager/test-vless-vision/config.json ]; then
      restart_vision_singbox_cfg /opt/vpn-manager/test-vless-vision/config.json
    fi
    ;;
  test-xray-exit.service)
    if [ -f /opt/vpn-manager/test-xray-exit/config.json ]; then
      stop_legacy_e2e_monolith_xray
      restart_xray_cfg /opt/vpn-manager/test-xray-exit/config.json
    fi
    ;;
  test-selfsteal-caddy.service)
    restart_caddy_cfg /opt/vpn-manager/test-selfsteal/Caddyfile
    ;;
  entry-hy2-p*.service)
    pair_ns="${unit#entry-hy2-}"
    pair_ns="${pair_ns%.service}"
    restart_hy2_cfg "/opt/vpn-manager/sidecars/${pair_ns}/entry/hy2/config.yaml"
    ;;
  entry-hy2-b-p*.service)
    pair_ns="${unit#entry-hy2-b-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/entry/hy2-b/config.yaml"
    if [ -f "$cfg" ]; then restart_hy2_cfg "$cfg"; fi
    ;;
  entry-tuic-p*.service)
    pair_ns="${unit#entry-tuic-}"
    pair_ns="${pair_ns%.service}"
    restart_singbox_cfg "/opt/vpn-manager/sidecars/${pair_ns}/entry/tuic/config.json"
    ;;
  entry-vless-vision-p*.service)
    pair_ns="${unit#entry-vless-vision-}"
    pair_ns="${pair_ns%.service}"
    for dir in /etc/vpn-relay/bb-*-entry; do
      [ -d "$dir" ] || continue
      bb_ns="$(basename "$dir")"
      bb_ns="${bb_ns%-entry}"
      restart_entry_backbone_xray_unit "vpn-backbone-${bb_ns}.service"
    done
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/entry/vless-vision/config.json"
    if [ -f "$cfg" ]; then restart_entry_vless_vision_cfg "$cfg"; fi
    ;;
  entry-xray-p*.service)
    pair_ns="${unit#entry-xray-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/entry/xray/config.json"
    if [ -f "$cfg" ]; then restart_xray_cfg "$cfg"; fi
    ;;
  entry-selfsteal-caddy-p*.service)
    pair_ns="${unit#entry-selfsteal-caddy-}"
    pair_ns="${pair_ns%.service}"
    restart_caddy_cfg "/opt/vpn-manager/sidecars/${pair_ns}/entry/selfsteal/Caddyfile"
    ;;
  vpn-relay-p*-entry.service|vpn-fast-p*-entry.service)
    /docker/e2e-relay-activate.sh entry
    ;;
  vpn-relay.service)
    /docker/e2e-relay-activate.sh "${ROLE:-exit}"
    ;;
  vpn-relay-p*-exit.service|vpn-fast-p*-exit.service)
    /docker/e2e-relay-activate.sh exit
    ;;
  vpn-backbone-watch-p*.service|vpn-backbone-watch.service|vpn-backbone-udp-exit-bb-*.service|vpn-ruexit-fw-bb-*.service|vpn-ruexit-fw.service)
  # Docker e2e: is-active shims treat these as always up; rollback must not rerun full exit activate.
    ;;
  vpn-backbone-xray-exit-bb-*.service)
    restart_exit_backbone_xray_unit "$unit"
    ;;
  exit-chain-gw-p*.service)
    pair_ns="${unit#exit-chain-gw-}"
    pair_ns="${pair_ns%.service}"
    cfg="/opt/vpn-manager/sidecars/${pair_ns}/chain-gw/config.json"
    if [ -f "$cfg" ]; then restart_xray_cfg "$cfg"; fi
    ;;
  vpn-backbone-xray-exit.service)
    for cfg in /etc/vpn-relay/bb-*-exit/backbone.json; do
      [ -f "$cfg" ] || continue
      bb_ns=$(basename "$(dirname "$cfg")")
      bb_ns="${bb_ns%-exit}"
      restart_exit_backbone_xray_unit "vpn-backbone-xray-exit-${bb_ns}.service"
    done
    ;;
  vpn-backbone-bb-*.service)
    restart_entry_backbone_xray_unit "$unit"
    ;;
  *)
    echo "e2e restart: unknown unit $unit" >&2
    exit 1
    ;;
esac
date -Iseconds >"$tsfile"
sleep 0.3