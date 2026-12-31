#!/usr/bin/env bash
# vpn-manager panel release helper (opt-in symlink layout under /opt/vpn-manager-releases).
set -euo pipefail

RELEASES_DIR="${VPN_MANAGER_RELEASES_DIR:-/opt/vpn-manager-releases}"
ACTIVE_LINK="${VPN_MANAGER_ACTIVE_LINK:-/opt/vpn-manager}"
MARKER_FILE="${VPN_MANAGER_RELEASE_MARKER:-/etc/vpn-manager/release-marker}"
STATE_DIR="${VPN_MANAGER_RELEASE_STATE_DIR:-/var/lib/vpn-manager/releases}"
KEEP_RELEASES="${VPN_MANAGER_RELEASE_KEEP:-5}"
PANEL_PORT="${PORT:-3000}"
STANDBY_PORT="${VPN_MANAGER_STANDBY_PORT:-3001}"
ENV_FILE="${VPN_MANAGER_ENV_FILE:-/etc/vpn-manager/env}"
UNIT_FILE="${VPN_MANAGER_UNIT_FILE:-/etc/systemd/system/vpn-manager.service}"
DB_PATH=""

usage() {
  cat <<'EOF'
Usage: panel-release.sh <stage|activate|rollback|prune> [release-id]

  stage <id>     Extract/build release into RELEASES_DIR/<id> (git archive + bun install + web build).
  activate <id>  Blue/green health check on STANDBY_PORT, switch ACTIVE_LINK, restart panel, rollback on failure.
  rollback       Re-point ACTIVE_LINK to previous release and restore DB backup when needed.
  prune          Remove old releases keeping KEEP_RELEASES newest.

Environment overrides: VPN_MANAGER_RELEASES_DIR, VPN_MANAGER_ACTIVE_LINK,
VPN_MANAGER_RELEASE_MARKER, VPN_MANAGER_RELEASE_KEEP, VPN_MANAGER_STANDBY_PORT.

Existing directory installs are not migrated automatically. Use stage/activate only after opting in.
EOF
}

log() { printf 'panel-release: %s\n' "$*"; }
die() { log "ERROR: $*"; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

load_db_path() {
  if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    set -a
    source "$ENV_FILE"
    set +a
  fi
  DB_PATH="${DATABASE_PATH:-/var/lib/vpn-manager/vpn-manager.sqlite}"
  case "$DB_PATH" in
    /*) ;;
    *) DB_PATH="/opt/vpn-manager/apps/server/$DB_PATH" ;;
  esac
}

read_marker() {
  if [ -f "$MARKER_FILE" ]; then
    tr -d '[:space:]' <"$MARKER_FILE"
  fi
}

write_marker() {
  local id="$1"
  mkdir -p "$(dirname "$MARKER_FILE")"
  printf '%s\n' "$id" >"$MARKER_FILE"
}

previous_release_link() {
  readlink -f "$ACTIVE_LINK" 2>/dev/null || true
}

stage_release() {
  local id="$1"
  local dest="$RELEASES_DIR/$id"
  require_cmd git
  require_cmd bun
  if [ -e "$dest" ]; then
    die "release directory already exists: $dest"
  fi
  mkdir -p "$dest"
  log "staging $id into $dest"
  git archive --format=tar HEAD | tar -x -C "$dest"
  (cd "$dest" && bun install --frozen-lockfile 2>/dev/null || bun install)
  (cd "$dest/apps/web" && bun run build)
  printf '%s\n' "$id" >"$dest/RELEASE_ID"
  log "stage complete: $dest"
}

health_check_url() {
  local port="$1"
  local slug="${WEB_BASE_PATH:-}"
  slug="${slug#/}"
  slug="${slug%/}"
  if [ -n "$slug" ]; then
    printf 'http://127.0.0.1:%s/%s/api/auth/me' "$port" "$slug"
  else
    printf 'http://127.0.0.1:%s/api/auth/me' "$port"
  fi
}

run_health_checks() {
  local port="$1"
  if [ "${VPN_MANAGER_RELEASE_TEST_MODE:-}" = "1" ]; then
    if [ -f "$STATE_DIR/force-health-fail" ]; then
      return 1
    fi
    return 0
  fi
  local url
  url=$(health_check_url "$port")
  curl -fsS --max-time 15 "$url" >/dev/null
  if [ -n "${VPN_MANAGER_HEALTH_SUB_TOKEN:-}" ]; then
    curl -fsS --max-time 15 -A 'v2rayN/6.42' \
      "http://127.0.0.1:${port}/sub/${VPN_MANAGER_HEALTH_SUB_TOKEN}" >/dev/null
  fi
  if [ -f "$DB_PATH" ]; then
    sqlite3 "$DB_PATH" 'PRAGMA integrity_check;' | grep -qx ok
    sqlite3 "$DB_PATH" 'PRAGMA user_version;'
  fi
}

start_standby_instance() {
  local release_dir="$1"
  if [ "${VPN_MANAGER_RELEASE_TEST_MODE:-}" = "1" ]; then
    return 0
  fi
  export PORT="$STANDBY_PORT"
  export VPN_MANAGER_SKIP_STARTUP_WRITES=1
  export VPN_MANAGER_READONLY=1
  bun "$release_dir/scripts/deploy/panel-health-serve.ts" &
  echo $! >"$STATE_DIR/standby.pid"
  sleep 2
}

stop_standby_instance() {
  if [ -f "$STATE_DIR/standby.pid" ]; then
    kill "$(cat "$STATE_DIR/standby.pid")" 2>/dev/null || true
    rm -f "$STATE_DIR/standby.pid"
  fi
}

backup_db_for_activate() {
  local ts backup
  ts="$(date +%s)"
  backup="$(dirname "$DB_PATH")/vpn-manager.sqlite.pre-release-$ts"
  mkdir -p "$(dirname "$backup")"
  cp -a "$DB_PATH" "$backup"
  printf '%s\n' "$backup" >"$STATE_DIR/last-db-backup"
  log "database backup: $backup"
}

restore_db_backup() {
  if [ -f "$STATE_DIR/last-db-backup" ]; then
    local backup
    backup="$(cat "$STATE_DIR/last-db-backup")"
    if [ -f "$backup" ]; then
      cp -a "$backup" "$DB_PATH"
      log "restored database from $backup"
    fi
  fi
}

activate_release() {
  local id="$1"
  local dest="$RELEASES_DIR/$id"
  [ -d "$dest" ] || die "release not found: $dest"
  mkdir -p "$STATE_DIR"
  load_db_path

  local prev
  prev="$(previous_release_link)"
  if [ -n "$prev" ]; then
    printf '%s\n' "$prev" >"$STATE_DIR/previous-release"
  fi

  if [ -f "$DB_PATH" ]; then
    backup_db_for_activate
    sqlite3 "$DB_PATH" 'PRAGMA user_version;' >"$STATE_DIR/pre-user-version" || true
  fi

  log "starting standby health check on port $STANDBY_PORT"
  start_standby_instance "$dest"
  if ! run_health_checks "$STANDBY_PORT"; then
    stop_standby_instance
    die "standby health check failed before cutover"
  fi
  stop_standby_instance

  log "switching active symlink to $dest"
  ln -sfn "$dest" "${ACTIVE_LINK}.next"
  mv -Tf "${ACTIVE_LINK}.next" "$ACTIVE_LINK"

  if [ "${VPN_MANAGER_RELEASE_TEST_MODE:-}" != "1" ]; then
    if systemctl is-active vpn-manager.service >/dev/null 2>&1; then
      systemctl stop vpn-manager.service
    fi
    unset VPN_MANAGER_SKIP_STARTUP_WRITES VPN_MANAGER_READONLY
    export PORT="$PANEL_PORT"
    if ! systemctl start vpn-manager.service; then
      log "activate failed after symlink switch — rolling back"
      rollback_release
      exit 1
    fi
    sleep 2
  fi
  if ! run_health_checks "$PANEL_PORT"; then
    log "post-activate health check failed — rolling back"
    rollback_release
    exit 1
  fi
  write_marker "$id"
  prune_releases
  log "activate complete: $id"
}

rollback_release() {
  mkdir -p "$STATE_DIR"
  load_db_path
  if [ ! -f "$STATE_DIR/previous-release" ]; then
    die "no previous release recorded in $STATE_DIR/previous-release"
  fi
  local prev
  prev="$(cat "$STATE_DIR/previous-release")"
  [ -d "$prev" ] || die "previous release path missing: $prev"

  if systemctl is-active vpn-manager.service >/dev/null 2>&1; then
    systemctl stop vpn-manager.service
  fi

  if [ -f "$STATE_DIR/pre-user-version" ] && [ -f "$DB_PATH" ]; then
    local before after
    before="$(cat "$STATE_DIR/pre-user-version")"
    after="$(sqlite3 "$DB_PATH" 'PRAGMA user_version;' 2>/dev/null || echo 0)"
    if [ "$before" != "$after" ]; then
      restore_db_backup
    fi
  else
    restore_db_backup
  fi

  ln -sfn "$prev" "${ACTIVE_LINK}.rollback"
  mv -Tf "${ACTIVE_LINK}.rollback" "$ACTIVE_LINK"
  if [ "${VPN_MANAGER_RELEASE_TEST_MODE:-}" != "1" ]; then
    systemctl start vpn-manager.service || true
  fi
  local marker
  marker="$(basename "$prev")"
  write_marker "$marker"
  log "rollback complete -> $prev"
}

prune_releases() {
  mkdir -p "$RELEASES_DIR"
  mapfile -t dirs < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
  local total=${#dirs[@]}
  if [ "$total" -le "$KEEP_RELEASES" ]; then
    return 0
  fi
  local drop=$((total - KEEP_RELEASES))
  local i
  for ((i=0; i<drop; i++)); do
    rm -rf "$RELEASES_DIR/${dirs[$i]}"
    log "pruned ${dirs[$i]}"
  done
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    stage)
      [ -n "${1:-}" ] || die "stage requires release id"
      stage_release "$1"
      ;;
    activate)
      [ -n "${1:-}" ] || die "activate requires release id"
      activate_release "$1"
      ;;
    rollback)
      rollback_release
      ;;
    prune)
      prune_releases
      ;;
    -h|--help|help|"")
      usage
      ;;
    *)
      die "unknown command: $cmd"
      ;;
  esac
}

main "$@"