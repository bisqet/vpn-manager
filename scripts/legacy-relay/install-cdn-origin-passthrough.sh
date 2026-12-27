#!/usr/bin/env bash
# Install systemd socket-activated TCP passthrough to a CDN origin (operator host).
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

DEFAULT_UNIT_NAME="vpn-cdn-origin-passthrough"
LEGACY_RELAY_ROOT="${LEGACY_RELAY_ROOT:-}"
if [[ -z "$LEGACY_RELAY_ROOT" ]]; then
  SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
else
  SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-${LEGACY_RELAY_ROOT}/etc/systemd/system}"
fi
SYSTEMCTL="${SYSTEMCTL_CMD:-systemctl}"
SS="${SS_CMD:-ss}"

usage() {
  cat <<'EOF'
Usage:
  install-cdn-origin-passthrough.sh <listen-port> <upstream-host> <upstream-port> [unit-name]
  install-cdn-origin-passthrough.sh --uninstall [unit-name]
  install-cdn-origin-passthrough.sh --render <listen-port> <upstream-host> <upstream-port> [unit-name]

Environment:
  LEGACY_RELAY_ROOT       prefix for staged installs (tests)
  SYSTEMD_SOCKET_PROXYD   path to systemd-socket-proxyd
  SYSTEMD_UNIT_DIR        unit directory (default $LEGACY_RELAY_ROOT/etc/systemd/system)
  SYSTEMCTL_CMD           systemctl stub (tests)
  SS_CMD                  ss stub (tests)
EOF
}

validate_port() {
  local label="$1"
  local value="$2"
  if [[ ! "$value" =~ ^[0-9]+$ ]] || ((value < 1 || value > 65535)); then
    echo "error: invalid ${label} port: ${value}" >&2
    exit 1
  fi
}

find_socket_proxyd() {
  if [[ -n "${SYSTEMD_SOCKET_PROXYD:-}" && -x "${SYSTEMD_SOCKET_PROXYD}" ]]; then
    printf '%s' "${SYSTEMD_SOCKET_PROXYD}"
    return 0
  fi
  local candidate
  for candidate in \
    /usr/lib/systemd/systemd-socket-proxyd \
    /lib/systemd/systemd-socket-proxyd \
    /usr/bin/systemd-socket-proxyd; do
    if [[ -x "$candidate" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

render_socket_unit() {
  local unit_name="$1"
  local listen_port="$2"
  cat <<EOF
[Unit]
Description=VPN CDN origin TCP passthrough socket (${unit_name})

[Socket]
ListenStream=0.0.0.0:${listen_port}
NoDelay=true

[Install]
WantedBy=sockets.target
EOF
}

render_service_unit() {
  local unit_name="$1"
  local upstream_host="$2"
  local upstream_port="$3"
  local proxyd="$4"
  cat <<EOF
[Unit]
Description=VPN CDN origin TCP passthrough (${unit_name})
Requires=${unit_name}.socket
After=${unit_name}.socket

[Service]
Type=simple
ExecStart=${proxyd} --connections-max=4096 ${upstream_host}:${upstream_port}
DynamicUser=yes
AmbientCapabilities=
CapabilityBoundingSet=
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictRealtime=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF
}

port_in_use_by_other() {
  local listen_port="$1"
  local unit_name="$2"
  local line
  if [[ -x "$SS" ]]; then
    line="$("$SS" -lntH "sport = :${listen_port}" 2>/dev/null | head -n1 || true)"
  elif command -v ss >/dev/null 2>&1; then
    line="$(ss -lntH "sport = :${listen_port}" 2>/dev/null | head -n1 || true)"
  else
    return 1
  fi
  if [[ -z "$line" ]]; then
    return 1
  fi
  if "${SYSTEMCTL}" is-active --quiet "${unit_name}.socket" 2>/dev/null; then
    return 1
  fi
  return 0
}

assert_port_available() {
  local listen_port="$1"
  local unit_name="$2"
  if port_in_use_by_other "$listen_port" "$unit_name"; then
    echo "error: listen port ${listen_port} is already in use by another process" >&2
    exit 1
  fi
}

cmd_render() {
  local listen_port="$1"
  local upstream_host="$2"
  local upstream_port="$3"
  local unit_name="${4:-$DEFAULT_UNIT_NAME}"
  validate_port listen "$listen_port"
  validate_port upstream "$upstream_port"
  if [[ -z "$upstream_host" ]]; then
    echo "error: upstream host required" >&2
    exit 1
  fi
  local proxyd="${SYSTEMD_SOCKET_PROXYD:-/usr/lib/systemd/systemd-socket-proxyd}"
  echo "=== ${unit_name}.socket ==="
  render_socket_unit "$unit_name" "$listen_port"
  echo "=== ${unit_name}.service ==="
  render_service_unit "$unit_name" "$upstream_host" "$upstream_port" "$proxyd"
}

cmd_uninstall() {
  local unit_name="${1:-$DEFAULT_UNIT_NAME}"
  "${SYSTEMCTL}" disable --now "${unit_name}.socket" 2>/dev/null || true
  "${SYSTEMCTL}" disable --now "${unit_name}.service" 2>/dev/null || true
  rm -f "${SYSTEMD_UNIT_DIR}/${unit_name}.socket" "${SYSTEMD_UNIT_DIR}/${unit_name}.service"
  "${SYSTEMCTL}" daemon-reload
  echo "Uninstalled ${unit_name}"
}

cmd_install() {
  local listen_port="$1"
  local upstream_host="$2"
  local upstream_port="$3"
  local unit_name="${4:-$DEFAULT_UNIT_NAME}"
  validate_port listen "$listen_port"
  validate_port upstream "$upstream_port"
  if [[ -z "$upstream_host" ]]; then
    echo "error: upstream host required" >&2
    exit 1
  fi
  if [[ -z "$LEGACY_RELAY_ROOT" && "$(id -u)" -ne 0 ]]; then
    echo "error: install requires root" >&2
    exit 1
  fi
  local proxyd
  proxyd="$(find_socket_proxyd)" || {
    echo "error: systemd-socket-proxyd not found; set SYSTEMD_SOCKET_PROXYD" >&2
    exit 1
  }

  assert_port_available "$listen_port" "$unit_name"

  local socket_path="${SYSTEMD_UNIT_DIR}/${unit_name}.socket"
  local service_path="${SYSTEMD_UNIT_DIR}/${unit_name}.service"
  local had_socket=0 had_service=0
  [[ -f "$socket_path" ]] && had_socket=1
  [[ -f "$service_path" ]] && had_service=1

  local socket_backup="" service_backup=""
  if ((had_socket)); then
    socket_backup="$(legacy_relay_stage_backup "$socket_path")"
  fi
  if ((had_service)); then
    service_backup="$(legacy_relay_stage_backup "$service_path")"
  fi

  rollback() {
    if [[ -n "$socket_backup" ]]; then
      legacy_relay_restore_backup "$socket_path" "$socket_backup"
      legacy_relay_remove_backup "$socket_backup"
    elif ((had_socket == 0)); then
      rm -f "$socket_path"
    fi
    if [[ -n "$service_backup" ]]; then
      legacy_relay_restore_backup "$service_path" "$service_backup"
      legacy_relay_remove_backup "$service_backup"
    elif ((had_service == 0)); then
      rm -f "$service_path"
    fi
    "${SYSTEMCTL}" daemon-reload 2>/dev/null || true
  }
  trap rollback ERR

  mkdir -p "$SYSTEMD_UNIT_DIR"
  render_socket_unit "$unit_name" "$listen_port" | legacy_relay_write_atomic "$socket_path"
  render_service_unit "$unit_name" "$upstream_host" "$upstream_port" "$proxyd" | legacy_relay_write_atomic "$service_path"

  "${SYSTEMCTL}" daemon-reload
  if ! "${SYSTEMCTL}" enable "${unit_name}.socket"; then
    echo "error: failed to enable ${unit_name}.socket" >&2
    rollback
    exit 1
  fi
  "${SYSTEMCTL}" restart "${unit_name}.socket"
  "${SYSTEMCTL}" restart "${unit_name}.service" 2>/dev/null || true

  legacy_relay_remove_backup "$socket_backup"
  legacy_relay_remove_backup "$service_backup"
  trap - ERR
  echo "Installed ${unit_name} listening on 0.0.0.0:${listen_port} -> ${upstream_host}:${upstream_port}"
}

main() {
  if [[ $# -lt 1 ]]; then
    usage >&2
    exit 1
  fi
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --render)
      shift
      [[ $# -ge 3 ]] || {
        usage >&2
        exit 1
      }
      cmd_render "$@"
      ;;
    --uninstall)
      shift
      cmd_uninstall "${1:-$DEFAULT_UNIT_NAME}"
      ;;
    *)
      [[ $# -ge 3 ]] || {
        usage >&2
        exit 1
      }
      cmd_install "$@"
      ;;
  esac
}

main "$@"