#!/usr/bin/env bash
# Install nginx /sub/ alt location + ensure watcher (legacy relay operator host).
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

DEFAULT_UPSTREAM="127.0.0.1:8790"
PATH_UNIT="vpn-subs-alt-ensure.path"
SERVICE_UNIT="vpn-subs-alt-ensure.service"
TIMER_UNIT="vpn-subs-alt-ensure.timer"
SYSTEMCTL="${SYSTEMCTL_CMD:-systemctl}"

LEGACY_RELAY_ROOT="${LEGACY_RELAY_ROOT:-}"
if [[ -z "$LEGACY_RELAY_ROOT" ]]; then
  ALT_SNIPPET_PATH="/etc/nginx/snippets/vpn-subs-alt-location.conf"
  ENSURE_SCRIPT="/usr/local/bin/ensure-vpn-subs-alt-include.sh"
  STATE_DIR="/var/lib/vpn-subs-alt"
  SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
  NGINX_TEST_CMD="${NGINX_TEST_CMD-nginx -t}"
  NGINX_RELOAD_CMD="${NGINX_RELOAD_CMD-systemctl reload nginx}"
else
  ALT_SNIPPET_PATH="${LEGACY_RELAY_ROOT}/etc/nginx/snippets/vpn-subs-alt-location.conf"
  ENSURE_SCRIPT="${LEGACY_RELAY_ROOT}/usr/local/bin/ensure-vpn-subs-alt-include.sh"
  STATE_DIR="${LEGACY_RELAY_ROOT}/var/lib/vpn-subs-alt"
  SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-${LEGACY_RELAY_ROOT}/etc/systemd/system}"
  NGINX_TEST_CMD="${NGINX_TEST_CMD:-true}"
  NGINX_RELOAD_CMD="${NGINX_RELOAD_CMD:-true}"
fi

ENV_FILE="${STATE_DIR}/ensure.env"
INSTALL_CONF="${STATE_DIR}/install.conf"
BACKUP_DIR="${STATE_DIR}/backups"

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
    proxy_hide_header Cache-Control;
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

shell_quote() {
  printf '%q' "$1"
}

write_install_conf() {
  local shared_snippet="$1"
  local allowed_host="$2"
  local upstream="$3"
  local include_line="$4"
  mkdir -p "$STATE_DIR"
  cat >"$INSTALL_CONF" <<EOF
SHARED_SNIPPET_PATH=$(shell_quote "$shared_snippet")
ALT_SNIPPET_PATH=$(shell_quote "$ALT_SNIPPET_PATH")
INCLUDE_LINE=$(shell_quote "$include_line")
ALLOWED_HOST=$(shell_quote "$allowed_host")
UPSTREAM=$(shell_quote "$upstream")
EOF
}

write_ensure_env() {
  local shared_snippet="$1"
  local include_line="$2"
  mkdir -p "$STATE_DIR"
  cat >"$ENV_FILE" <<EOF
SHARED_SNIPPET_PATH=$(shell_quote "$shared_snippet")
ALT_SNIPPET_PATH=$(shell_quote "$ALT_SNIPPET_PATH")
INCLUDE_LINE=$(shell_quote "$include_line")
VPN_SUBS_ALT_BACKUP_DIR=$(shell_quote "$BACKUP_DIR")
NGINX_TEST_CMD=$(shell_quote "$NGINX_TEST_CMD")
NGINX_RELOAD_CMD=$(shell_quote "$NGINX_RELOAD_CMD")
EOF
}

emit_installed_ensure_script() {
  local include_line="$1"
  install -d "$(dirname "$ENSURE_SCRIPT")"
  cat >"$ENSURE_SCRIPT" <<'INSTALLED_ENSURE'
#!/usr/bin/env bash
set -Eeuo pipefail

ENV_FILE="${VPN_SUBS_ALT_ENV_FILE:-__ENV_FILE__}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

BACKUP_DIR="${VPN_SUBS_ALT_BACKUP_DIR:-__BACKUP_DIR__}"
SHARED_SNIPPET_PATH="${SHARED_SNIPPET_PATH:-}"
ALT_SNIPPET_PATH="${ALT_SNIPPET_PATH:-__ALT_SNIPPET__}"
INCLUDE_LINE="${INCLUDE_LINE:-__INCLUDE_LINE__}"
NGINX_TEST_CMD="${NGINX_TEST_CMD-nginx -t}"
NGINX_RELOAD_CMD="${NGINX_RELOAD_CMD-systemctl reload nginx}"

legacy_relay_backup_file_outside() {
  local target="$1"
  local dir="$2"
  local name
  name="$(basename "$target")"
  mkdir -p "$dir"
  [[ -e "$target" ]] || return 0
  local backup="${dir}/${name}.bak"
  cp -a "$target" "$backup"
  printf '%s' "$backup"
}

legacy_relay_restore_backup() {
  local target="$1"
  local backup="$2"
  [[ -n "$backup" && -f "$backup" ]] && cp -a "$backup" "$target"
}

legacy_relay_remove_backup() {
  local backup="$1"
  [[ -n "$backup" && -f "$backup" ]] && rm -f "$backup"
}

legacy_relay_write_atomic() {
  local target="$1"
  local dir mode owner tmp
  dir="$(dirname "$target")"
  mkdir -p "$dir"
  if [[ -e "$target" ]]; then
    mode="$(stat -c '%a' "$target")"
    owner="$(stat -c '%u:%g' "$target")"
  else
    mode="0644"
    owner=""
  fi
  tmp="$(mktemp "${dir}/.legacy-relay.XXXXXX")"
  cat >"$tmp"
  [[ -n "$owner" ]] && chown "$owner" "$tmp" 2>/dev/null || true
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$target"
}

snippet_has_include() {
  local file="$1"
  local needle="$2"
  [[ -f "$file" ]] || return 1
  grep -qxF "$needle" "$file" 2>/dev/null || grep -qF "$needle" "$file" 2>/dev/null
}

run_nginx_test() { eval "$NGINX_TEST_CMD"; }
run_nginx_reload() {
  [[ -z "$NGINX_RELOAD_CMD" ]] && return 0
  eval "$NGINX_RELOAD_CMD"
}

if [[ ! -f "$ALT_SNIPPET_PATH" || ! -f "$SHARED_SNIPPET_PATH" ]]; then
  echo "error: missing nginx snippet paths" >&2
  exit 1
fi

if snippet_has_include "$SHARED_SNIPPET_PATH" "$INCLUDE_LINE"; then
  if [[ "${VPN_SUBS_ALT_FORCE_RELOAD:-0}" == "1" ]]; then
    run_nginx_test || { echo "error: nginx config test failed" >&2; exit 1; }
    run_nginx_reload || { echo "error: nginx reload failed" >&2; exit 1; }
  fi
  exit 0
fi

backup=""
rollback() {
  legacy_relay_restore_backup "$SHARED_SNIPPET_PATH" "$backup"
  legacy_relay_remove_backup "$backup"
}
backup="$(legacy_relay_backup_file_outside "$SHARED_SNIPPET_PATH" "$BACKUP_DIR")"
trap rollback ERR
merged="$(mktemp)"
{ printf '%s\n' "$INCLUDE_LINE"; cat "$SHARED_SNIPPET_PATH"; } >"$merged"
legacy_relay_write_atomic "$SHARED_SNIPPET_PATH" <"$merged"
rm -f "$merged"
run_nginx_test || { rollback; trap - ERR; echo "error: nginx config test failed" >&2; exit 1; }
run_nginx_reload || { rollback; trap - ERR; echo "error: nginx reload failed" >&2; exit 1; }
trap - ERR
legacy_relay_remove_backup "$backup"
INSTALLED_ENSURE
  chmod 0755 "$ENSURE_SCRIPT"
  sed -i \
    -e "s|__ENV_FILE__|${ENV_FILE}|g" \
    -e "s|__BACKUP_DIR__|${BACKUP_DIR}|g" \
    -e "s|__ALT_SNIPPET__|${ALT_SNIPPET_PATH}|g" \
    -e "s|__INCLUDE_LINE__|${include_line}|g" \
    "$ENSURE_SCRIPT"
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
EnvironmentFile=-${ENV_FILE}
ExecStart=${ENSURE_SCRIPT}

[Install]
WantedBy=multi-user.target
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

remove_include_line() {
  local file="$1"
  local line="$2"
  local tmp
  tmp="$(mktemp)"
  grep -vxF "$line" "$file" >"$tmp" || true
  legacy_relay_write_atomic "$file" <"$tmp"
  rm -f "$tmp"
}

cmd_render_location() {
  local allowed_host="$1"
  local upstream="${2:-$DEFAULT_UPSTREAM}"
  validate_hostname "$allowed_host"
  render_alt_location_snippet "$allowed_host" "$upstream"
}

snippet_has_include() {
  local file="$1"
  local needle="$2"
  [[ -f "$file" ]] || return 1
  grep -qxF "$needle" "$file" 2>/dev/null || grep -qF "$needle" "$file" 2>/dev/null
}

cmd_uninstall() {
  local shared_snippet="" include_line="include ${ALT_SNIPPET_PATH};"
  if [[ -f "$ENV_FILE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
  fi
  if [[ -f "$INSTALL_CONF" ]]; then
    # shellcheck disable=SC1090
    source "$INSTALL_CONF"
    shared_snippet="${SHARED_SNIPPET_PATH:-}"
    include_line="${INCLUDE_LINE:-include ${ALT_SNIPPET_PATH};}"
  fi

  "${SYSTEMCTL}" disable --now "${TIMER_UNIT}" 2>/dev/null || true
  "${SYSTEMCTL}" disable --now "${PATH_UNIT}" 2>/dev/null || true
  rm -f \
    "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}" \
    "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}" \
    "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}"

  if [[ -n "$shared_snippet" && -f "$shared_snippet" ]] && snippet_has_include "$shared_snippet" "$include_line"; then
    local backup=""
    backup="$(legacy_relay_backup_file_outside "$shared_snippet" "$BACKUP_DIR")"
    rollback_uninstall() {
      legacy_relay_restore_backup "$shared_snippet" "$backup"
      legacy_relay_remove_backup "$backup"
    }
    trap rollback_uninstall ERR
    remove_include_line "$shared_snippet" "$include_line"
    if ! eval "$NGINX_TEST_CMD"; then
      rollback_uninstall
      trap - ERR
      echo "error: nginx config test failed during uninstall; restored shared snippet" >&2
      exit 1
    fi
    if ! eval "$NGINX_RELOAD_CMD"; then
      rollback_uninstall
      trap - ERR
      echo "error: nginx reload failed during uninstall; restored shared snippet" >&2
      exit 1
    fi
    trap - ERR
    legacy_relay_remove_backup "$backup"
  fi

  rm -f "$ALT_SNIPPET_PATH" "$ENSURE_SCRIPT" "$ENV_FILE" "$INSTALL_CONF"
  rm -rf "$BACKUP_DIR"
  "${SYSTEMCTL}" daemon-reload
  echo "Uninstalled nginx subs-alt"
}

cmd_install() {
  local shared_snippet="$1"
  local allowed_host="$2"
  local upstream="${3:-$DEFAULT_UPSTREAM}"
  validate_hostname "$allowed_host"
  if [[ -z "$LEGACY_RELAY_ROOT" && "$(id -u)" -ne 0 ]]; then
    echo "error: install requires root" >&2
    exit 1
  fi
  if [[ ! -f "$shared_snippet" ]]; then
    echo "error: shared snippet does not exist: ${shared_snippet}" >&2
    exit 1
  fi

  local include_line="include ${ALT_SNIPPET_PATH};"
  local watch_dir
  watch_dir="$(dirname "$shared_snippet")"

  local had_alt=0 had_path=0 had_service=0 had_timer=0
  local had_ensure=0 had_env=0 had_install_conf=0
  [[ -f "$ALT_SNIPPET_PATH" ]] && had_alt=1
  [[ -f "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}" ]] && had_path=1
  [[ -f "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}" ]] && had_service=1
  [[ -f "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}" ]] && had_timer=1
  [[ -f "$ENSURE_SCRIPT" ]] && had_ensure=1
  [[ -f "$ENV_FILE" ]] && had_env=1
  [[ -f "$INSTALL_CONF" ]] && had_install_conf=1

  local alt_backup="" path_backup="" service_backup="" timer_backup=""
  local ensure_backup="" env_backup="" install_conf_backup=""
  ((had_alt)) && alt_backup="$(legacy_relay_stage_backup "$ALT_SNIPPET_PATH")"
  ((had_path)) && path_backup="$(legacy_relay_stage_backup "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}")"
  ((had_service)) && service_backup="$(legacy_relay_stage_backup "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}")"
  ((had_timer)) && timer_backup="$(legacy_relay_stage_backup "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}")"
  ((had_ensure)) && ensure_backup="$(legacy_relay_stage_backup "$ENSURE_SCRIPT")"
  ((had_env)) && env_backup="$(legacy_relay_stage_backup "$ENV_FILE")"
  ((had_install_conf)) && install_conf_backup="$(legacy_relay_stage_backup "$INSTALL_CONF")"

  rollback() {
    [[ -n "$alt_backup" ]] && legacy_relay_restore_backup "$ALT_SNIPPET_PATH" "$alt_backup"
    [[ -n "$path_backup" ]] && legacy_relay_restore_backup "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}" "$path_backup"
    [[ -n "$service_backup" ]] && legacy_relay_restore_backup "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}" "$service_backup"
    [[ -n "$timer_backup" ]] && legacy_relay_restore_backup "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}" "$timer_backup"
    legacy_relay_remove_backup "$alt_backup"
    legacy_relay_remove_backup "$path_backup"
    legacy_relay_remove_backup "$service_backup"
    legacy_relay_remove_backup "$timer_backup"
    if ((had_path == 0)); then
      rm -f "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}" "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}" "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}"
    fi
    if ((had_alt == 0)); then
      rm -f "$ALT_SNIPPET_PATH"
    fi
    if ((had_ensure)); then
      [[ -n "$ensure_backup" ]] && legacy_relay_restore_backup "$ENSURE_SCRIPT" "$ensure_backup"
      legacy_relay_remove_backup "$ensure_backup"
    else
      rm -f "$ENSURE_SCRIPT"
    fi
    if ((had_env)); then
      [[ -n "$env_backup" ]] && legacy_relay_restore_backup "$ENV_FILE" "$env_backup"
      legacy_relay_remove_backup "$env_backup"
    else
      rm -f "$ENV_FILE"
    fi
    if ((had_install_conf)); then
      [[ -n "$install_conf_backup" ]] && legacy_relay_restore_backup "$INSTALL_CONF" "$install_conf_backup"
      legacy_relay_remove_backup "$install_conf_backup"
    else
      rm -f "$INSTALL_CONF"
    fi
    "${SYSTEMCTL}" daemon-reload 2>/dev/null || true
  }
  trap rollback ERR

  mkdir -p "$(dirname "$ALT_SNIPPET_PATH")" "$STATE_DIR"
  render_alt_location_snippet "$allowed_host" "$upstream" | legacy_relay_write_atomic "$ALT_SNIPPET_PATH"

  write_install_conf "$shared_snippet" "$allowed_host" "$upstream" "$include_line"
  write_ensure_env "$shared_snippet" "$include_line"
  emit_installed_ensure_script "$include_line"

  render_path_unit "$watch_dir" | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${PATH_UNIT}"
  render_service_unit | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${SERVICE_UNIT}"
  render_timer_unit | legacy_relay_write_atomic "${SYSTEMD_UNIT_DIR}/${TIMER_UNIT}"

  "${SYSTEMCTL}" daemon-reload
  if ! "${SYSTEMCTL}" enable --now "${PATH_UNIT}" "${TIMER_UNIT}"; then
    echo "error: failed to enable vpn-subs-alt systemd units" >&2
    rollback
    exit 1
  fi

  VPN_SUBS_ALT_FORCE_RELOAD=1 SHARED_SNIPPET_PATH="$shared_snippet" ALT_SNIPPET_PATH="$ALT_SNIPPET_PATH" \
    INCLUDE_LINE="$include_line" VPN_SUBS_ALT_BACKUP_DIR="$BACKUP_DIR" \
    NGINX_TEST_CMD="$NGINX_TEST_CMD" NGINX_RELOAD_CMD="$NGINX_RELOAD_CMD" \
    bash "${SCRIPT_DIR}/ensure-vpn-subs-alt-include.sh"

  legacy_relay_remove_backup "$alt_backup"
  legacy_relay_remove_backup "$path_backup"
  legacy_relay_remove_backup "$service_backup"
  legacy_relay_remove_backup "$timer_backup"
  legacy_relay_remove_backup "$ensure_backup"
  legacy_relay_remove_backup "$env_backup"
  legacy_relay_remove_backup "$install_conf_backup"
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