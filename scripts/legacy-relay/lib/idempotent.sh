# Shared helpers for idempotent legacy-relay installers (source, do not execute).
legacy_relay_timestamp() {
  date -u +%Y%m%dT%H%M%SZ
}

legacy_relay_backup_file() {
  local target="$1"
  if [[ ! -e "$target" ]]; then
    return 0
  fi
  local backup="${target}.bak.$(legacy_relay_timestamp)"
  cp -a "$target" "$backup"
  printf '%s' "$backup"
}

legacy_relay_rollback_dir() {
  if [[ -n "${LEGACY_RELAY_ROLLBACK_DIR:-}" ]]; then
    printf '%s' "${LEGACY_RELAY_ROLLBACK_DIR}"
  elif [[ -n "${LEGACY_RELAY_ROOT:-}" ]]; then
    printf '%s' "${LEGACY_RELAY_ROOT}/var/backups/vpn-manager-legacy-relay"
  else
    printf '%s' "/var/backups/vpn-manager-legacy-relay"
  fi
}

legacy_relay_stage_backup() {
  local target="$1"
  local dir
  dir="$(legacy_relay_rollback_dir)"
  mkdir -p "$dir"
  legacy_relay_backup_file_outside "$target" "$dir"
}

legacy_relay_backup_file_outside() {
  # One rolling backup under backup_dir (not beside the live file).
  local target="$1"
  local backup_dir="$2"
  local name
  name="$(basename "$target")"
  mkdir -p "$backup_dir"
  if [[ ! -e "$target" ]]; then
    return 0
  fi
  local backup="${backup_dir}/${name}.bak"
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

legacy_relay_restore_backup_bytes() {
  local target="$1"
  local backup="$2"
  if [[ -n "$backup" && -f "$backup" ]]; then
    cp -a "$backup" "$target"
  fi
}

legacy_relay_remove_backup() {
  local backup="$1"
  if [[ -n "$backup" && -f "$backup" ]]; then
    rm -f "$backup"
    rmdir "$(dirname "$backup")" 2>/dev/null || true
  fi
}

legacy_relay_copy_preserving_ref() {
  local src="$1"
  local dst="$2"
  local ref="$3"
  local mode owner
  mode="$(stat -c '%a' "$ref")"
  owner="$(stat -c '%u:%g' "$ref")"
  cp "$src" "$dst"
  chown "$owner" "$dst" 2>/dev/null || true
  chmod "$mode" "$dst"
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
  if [[ -n "$owner" ]]; then
    chown "$owner" "$tmp" 2>/dev/null || true
  fi
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$target"
}
