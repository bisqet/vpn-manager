# Shared helpers for idempotent legacy-relay installers (source, do not execute).
set -euo pipefail

legacy_relay_timestamp() {
  date -u +%Y%m%dT%H%M%SZ
}

legacy_relay_backup_file() {
  # usage: legacy_relay_backup_file /path/to/file -> prints backup path
  local target="$1"
  if [[ ! -e "$target" ]]; then
    return 0
  fi
  local backup="${target}.bak.$(legacy_relay_timestamp)"
  cp -a "$target" "$backup"
  printf '%s' "$backup"
}

legacy_relay_restore_backup() {
  local target="$1"
  local backup="$2"
  if [[ -n "$backup" && -f "$backup" ]]; then
    cp -a "$backup" "$target"
  fi
}

legacy_relay_write_atomic() {
  # usage: legacy_relay_write_atomic /path/to/file < contents on stdin
  local target="$1"
  local dir mode owner group tmp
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
  if [[ -n "$owner" ]]; then
    chown "$owner" "$tmp" 2>/dev/null || true
  fi
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$target"
}