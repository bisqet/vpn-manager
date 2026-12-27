#!/usr/bin/env bash
# Ensure shared nginx snippet includes vpn-subs-alt-location.conf (idempotent).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

DEFAULT_SHARED_SNIPPET="/etc/nginx/snippets/example-shared.conf"
DEFAULT_ALT_SNIPPET="/etc/nginx/snippets/vpn-subs-alt-location.conf"
DEFAULT_INCLUDE_LINE="include /etc/nginx/snippets/vpn-subs-alt-location.conf;"

SHARED_SNIPPET_PATH="${SHARED_SNIPPET_PATH:-$DEFAULT_SHARED_SNIPPET}"
ALT_SNIPPET_PATH="${ALT_SNIPPET_PATH:-$DEFAULT_ALT_SNIPPET}"
INCLUDE_LINE="${INCLUDE_LINE:-$DEFAULT_INCLUDE_LINE}"
NGINX_TEST_CMD="${NGINX_TEST_CMD:-nginx -t}"
NGINX_RELOAD_CMD="${NGINX_RELOAD_CMD:-systemctl reload nginx}"

usage() {
  cat <<'EOF'
Usage: ensure-vpn-subs-alt-include.sh

Prepends the vpn-subs-alt include to SHARED_SNIPPET_PATH when missing, then validates
nginx config and reloads. No-op when the include is already present.

Environment overrides (for tests):
  SHARED_SNIPPET_PATH   path to hook snippet (required for production install)
  ALT_SNIPPET_PATH      dedicated /sub/ snippet (must exist)
  INCLUDE_LINE          include directive to prepend
  NGINX_TEST_CMD        command to validate config
  NGINX_RELOAD_CMD      command to reload nginx after success
EOF
}

snippet_has_include() {
  local file="$1"
  local needle="$2"
  [[ -f "$file" ]] || return 1
  grep -qxF "$needle" "$file" 2>/dev/null && return 0
  grep -qF "$needle" "$file" 2>/dev/null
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
    exit 0
  fi

  local backup=""
  backup="$(legacy_relay_backup_file "$SHARED_SNIPPET_PATH")"

  rollback() {
    legacy_relay_restore_backup "$SHARED_SNIPPET_PATH" "$backup"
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

  if ! eval "$NGINX_TEST_CMD"; then
    rollback
    trap - ERR
    echo "error: nginx config test failed; restored ${SHARED_SNIPPET_PATH}" >&2
    exit 1
  fi
  trap - ERR

  if [[ -n "$NGINX_RELOAD_CMD" ]]; then
    eval "$NGINX_RELOAD_CMD" || true
  fi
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