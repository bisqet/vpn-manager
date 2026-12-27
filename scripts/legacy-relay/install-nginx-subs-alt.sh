#!/usr/bin/env bash
# Install nginx /sub/ alt location + ensure watcher (legacy relay operator host).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

DEFAULT_SHARED_SNIPPET="/etc/nginx/snippets/example-shared.conf"
DEFAULT_UPSTREAM="127.0.0.1:8790"
ALT_SNIPPET_PATH="/etc/nginx/snippets/vpn-subs-alt-location.conf"
ENSURE_SCRIPT="/usr/local/bin/ensure-vpn-subs-alt-include.sh"
PATH_UNIT="vpn-subs-alt-ensure.path"
SERVICE_UNIT="vpn-subs-alt-ensure.service"
TIMER_UNIT="vpn-subs-alt-ensure.timer"
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"

usage() {
  cat <<'EOF'
Usage:
  install-nginx-subs-alt.sh <shared-snippet-path> <allowed-hostname> [upstream-host:port]
  install-nginx-subs-alt.sh --uninstall
  install-nginx-subs-alt.sh --render-location <allowed-hostname> [upstream-host:port]

upstream defaults to 127.0.0.1:8790
EOF
}

validate_hostname() {
  local host="$1"
  if [[ -z "$host" || "$host" == *"/"* || "$host" == *" "* ]]; then
    echo "error: invalid allowed hostname" >&2
    exit 1
  fi
}

render_alt_location_snippet() {
  local allowed_host="$1"
  local upstream="$2"
  cat <<EOF
# Managed by vpn-manager scripts/legacy-relay — subscription /sub/ alt path
location ^~ /sub/ {
    if (\$host != '${allowed_host}') {
        return 404;
    }
    limit_except GET HEAD {
        deny all;
    }
    access_log off;
    gzip off;
    add_header Cache-Control "no-store" always;
    add_header X-Content-Type-Options "nosniff" always;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host \$host;
    proxy_set_header User-Agent \$http_user_agent;
    proxy_pass http://${upstream};
}
EOF
}

render_path_unit() {
  local watch_dir="$1"
  cat <<EOF
[Unit]
Description=Watch shared nginx snippet for vpn-subs-alt ensure

[Path]
PathChanged=${watch_dir}
Unit=${SERVICE_UNIT}

[Install]
WantedBy=multi-user.target
EOF
}

render_service_unit() {
  cat <<EOF
[Unit]
Description=Ensure vpn-subs-alt include in shared nginx snippet

[Service]
Type=oneshot
ExecStart=${ENSURE_SCRIPT}
EOF
}

render_timer_unit() {
  cat <<EOF
[Unit]
Description=Periodic vpn-subs-alt ensure fallback

[Timer]
OnBootSec=30s
OnUnitActiveSec=2min
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

cmd_render_location() {
  local allowed_host="$1"
  local upstream="${2:-$DEFAULT_UPSTREAM}"
  validate_hostname "$allowed_host"
  render_alt_location_snippet "$allowed_host" "$upstream"
}

cmd_uninstall() {
  systemctl disable --now "${TIMER_UNIT}" 2>/dev/null || true
  systemctl disable --now "${PATH_UNIT}" 2>/dev/null || true
  rm -f \
    "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}" \
    "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}" \
    "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}" \
    "$ENSURE_SCRIPT" \
    "$ALT_SNIPPET_PATH"
  systemctl daemon-reload
  echo "Removed nginx subs-alt helper (shared snippet hook not reverted automatically)"
}

cmd_install() {
  local shared_snippet="$1"
  local allowed_host="$2"
  local upstream="${3:-$DEFAULT_UPSTREAM}"
  validate_hostname "$allowed_host"
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "error: install requires root" >&2
    exit 1
  fi
  if [[ ! -f "$shared_snippet" ]]; then
    echo "error: shared snippet does not exist: ${shared_snippet}" >&2
    exit 1
  fi

  local watch_dir
  watch_dir="$(dirname "$shared_snippet")"

  local alt_backup="" ensure_backup=""
  if [[ -f "$ALT_SNIPPET_PATH" ]]; then
    alt_backup="$(legacy_relay_backup_file "$ALT_SNIPPET_PATH")"
  fi

  install -d "$(dirname "$ENSURE_SCRIPT")"
  if [[ -f "$ENSURE_SCRIPT" ]]; then
    ensure_backup="$(legacy_relay_backup_file "$ENSURE_SCRIPT")"
  fi

  rollback() {
    legacy_relay_restore_backup "$ALT_SNIPPET_PATH" "$alt_backup"
    legacy_relay_restore_backup "$ENSURE_SCRIPT" "$ensure_backup"
  }
  trap rollback ERR

  render_alt_location_snippet "$allowed_host" "$upstream" | legacy_relay_write_atomic "$ALT_SNIPPET_PATH"

  install -m 0755 "${SCRIPT_DIR}/ensure-vpn-subs-alt-include.sh" "$ENSURE_SCRIPT"

  SHARED_SNIPPET_PATH="$shared_snippet" "$ENSURE_SCRIPT"

  render_path_unit "$watch_dir" | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}"
  render_service_unit | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}"
  render_timer_unit | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}"

  systemctl daemon-reload
  systemctl enable --now "${PATH_UNIT}" "${TIMER_UNIT}"
  SHARED_SNIPPET_PATH="$shared_snippet" "$ENSURE_SCRIPT"
  trap - ERR
  echo "Installed nginx subs-alt for host ${allowed_host} -> ${upstream}"
}

main() {
  if [[ $# -lt 1 ]]; then
    usage >&2
    exit 1
  fi
  case "$1" in
    -h | --help)
      usage
      ;;
    --render-location)
      shift
      [[ $# -ge 1 ]] || {
        usage >&2
        exit 1
      }
      cmd_render_location "$@"
      ;;
    --uninstall)
      cmd_uninstall
      ;;
    *)
      [[ $# -ge 2 ]] || {
        usage >&2
        exit 1
      }
      cmd_install "$@"
      ;;
  esac
}

main "$@"