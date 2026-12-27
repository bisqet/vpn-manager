#!/usr/bin/env bash
# Ensure shared nginx snippet includes vpn-subs-alt-location.conf (idempotent).
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

DEFAULT_SHARED_SNIPPET="/etc/nginx/snippets/example-shared.conf"
DEFAULT_ALT_SNIPPET="/etc/nginx/snippets/vpn-subs-alt-location.conf"
DEFAULT_INCLUDE_LINE="include /etc/nginx/snippets/vpn-subs-alt-location.conf;"
DEFAULT_BACKUP_DIR="/var/lib/vpn-subs-alt/backups"

SHARED_SNIPPET_PATH="${SHARED_SNIPPET_PATH:-$DEFAULT_SHARED_SNIPPET}"
ALT_SNIPPET_PATH="${ALT_SNIPPET_PATH:-$DEFAULT_ALT_SNIPPET}"
INCLUDE_LINE="${INCLUDE_LINE:-$DEFAULT_INCLUDE_LINE}"
BACKUP_DIR="${VPN_SUBS_ALT_BACKUP_DIR:-$DEFAULT_BACKUP_DIR}"
NGINX_TEST_CMD="${NGINX_TEST_CMD-nginx -t}"
NGINX_RELOAD_CMD="${NGINX_RELOAD_CMD-systemctl reload nginx}"

usage() {
  cat <<'EOF'
Usage: ensure-vpn-subs-alt-include.sh

Prepends the vpn-subs-alt include to SHARED_SNIPPET_PATH when missing, validates nginx,
and reloads. When the include exists, exits unless VPN_SUBS_ALT_FORCE_RELOAD=1.

Environment:
  SHARED_SNIPPET_PATH, ALT_SNIPPET_PATH, INCLUDE_LINE
  VPN_SUBS_ALT_BACKUP_DIR   rolling backup directory (outside the snippet tree)
  VPN_SUBS_ALT_FORCE_RELOAD set to 1 to nginx -t + reload when include already present
  NGINX_TEST_CMD, NGINX_RELOAD_CMD
EOF
}

snippet_has_include() {
  local file="$1"
  local needle="$2"
  [[ -f "$file" ]] || return 1
  grep -qxF "$needle" "$file" 2>/dev/null || grep -qF "$needle" "$file" 2>/dev/null
}

run_nginx_test() {
  eval "$NGINX_TEST_CMD"
}

run_nginx_reload() {
  if [[ -z "$NGINX_RELOAD_CMD" ]]; then
    return 0
  fi
  eval "$NGINX_RELOAD_CMD"
}

cmd_ensure() {
  if [[ ! -f "$ALT_SNIPPET_PATH" ]]; then
    echo "error: alt snippet not found: ${ALT_SNIPPET_PATH}" >&2
    exit 1
  fi
  if [[ ! -f "$SHARED_SNIPPET_PATH" ]]; then
    echo "error: shared snippet not found: ${SHARED_SNIPPET_PATH}" >&2
    exit 1
  fi

  if snippet_has_include "$SHARED_SNIPPET_PATH" "$INCLUDE_LINE"; then
    if [[ "${VPN_SUBS_ALT_FORCE_RELOAD:-0}" == "1" ]]; then
      if ! run_nginx_test; then
        echo "error: nginx config test failed" >&2
        exit 1
      fi
      if ! run_nginx_reload; then
        echo "error: nginx reload failed" >&2
        exit 1
      fi
    fi
    exit 0
  fi

  local backup=""
  backup="$(legacy_relay_backup_file_outside "$SHARED_SNIPPET_PATH" "$BACKUP_DIR")"

  rollback() {
    if [[ -n "$backup" ]]; then
      legacy_relay_restore_backup "$SHARED_SNIPPET_PATH" "$backup"
      legacy_relay_remove_backup "$backup"
    fi
  }
  trap rollback ERR

  local merged
  merged="$(mktemp)"
  {
    printf '%s\n' "$INCLUDE_LINE"
    cat "$SHARED_SNIPPET_PATH"
  } >"$merged"
  legacy_relay_write_atomic "$SHARED_SNIPPET_PATH" <"$merged"
  rm -f "$merged"

  if ! run_nginx_test; then
    rollback
    trap - ERR
    echo "error: nginx config test failed; restored ${SHARED_SNIPPET_PATH}" >&2
    exit 1
  fi
  if ! run_nginx_reload; then
    rollback
    trap - ERR
    echo "error: nginx reload failed; restored ${SHARED_SNIPPET_PATH}" >&2
    exit 1
  fi
  trap - ERR
  legacy_relay_remove_backup "$backup"
}

main() {
  case "${1:-}" in
    -h | --help)
      usage
      exit 0
      ;;
    *)
      cmd_ensure
      ;;
  esac
}

main "$@"