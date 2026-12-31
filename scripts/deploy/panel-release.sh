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
DB_PATH=""

usage() {
  cat <<'EOF'
Usage: panel-release.sh <stage|activate|rollback|prune> [release-id]

  stage <id>     Extract/build release into RELEASES_DIR/<id> (git archive at ref + bun build).
  activate <id>  Blue/green health check on STANDBY_PORT, switch ACTIVE_LINK, restart panel, rollback on failure.
  rollback       Re-point ACTIVE_LINK to previous release and restore DB backup when needed.
  prune          Remove old releases keeping KEEP_RELEASES newest (never current/previous).

Existing directory installs: first activate migrates a plain directory to RELEASES_DIR/<id> + symlink.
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

previous_release_path() {
  if [ -f "$STATE_DIR/previous-release" ]; then
    tr -d '[:space:]' <"$STATE_DIR/previous-release"
  fi
}

active_release_path() {
  if [ -L "$ACTIVE_LINK" ]; then
    readlink -f "$ACTIVE_LINK"
  elif [ -d "$ACTIVE_LINK" ]; then
    printf '%s\n' "$ACTIVE_LINK"
  fi
}

migrate_directory_install() {
  if [ -e "$ACTIVE_LINK" ] && [ ! -L "$ACTIVE_LINK" ]; then
    local id
    id="$(read_marker)"
    [ -n "$id" ] || id="migrated-$(date +%s)"
    mkdir -p "$RELEASES_DIR"
    local dest="$RELEASES_DIR/$id"
    if [ -e "$dest" ]; then
      id="migrated-$(date +%s)"
      dest="$RELEASES_DIR/$id"
    fi
    log "migrating directory install $ACTIVE_LINK -> $dest"
    mv "$ACTIVE_LINK" "$dest"
    ln -sfn "$dest" "$ACTIVE_LINK"
    write_marker "$id"
  fi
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
  if git rev-parse --verify "$id^{commit}" >/dev/null 2>&1; then
    git archive --format=tar "$id" | tar -x -C "$dest"
  else
    die "git ref not found: $id"
  fi
  if [ "${VPN_MANAGER_RELEASE_TEST_SKIP_BUILD:-}" != "1" ]; then
    (cd "$dest" && bun install --frozen-lockfile 2>/dev/null || bun install)
    (cd "$dest/apps/web" && bun run build)
  fi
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
  require_cmd sqlite3
  ts="$(date +%s)"
  backup="$(dirname "$DB_PATH")/vpn-manager.sqlite.pre-release-$ts"
  mkdir -p "$(dirname "$backup")"
  sqlite3 "$DB_PATH" "PRAGMA wal_checkpoint(TRUNCATE);"
  sqlite3 "$DB_PATH" ".backup '$backup'"
  chmod 600 "$backup" || true
  printf '%s\n' "$backup" >"$STATE_DIR/last-db-backup"
  log "database backup: $backup"
}

restore_db_backup() {
  if [ ! -f "$STATE_DIR/last-db-backup" ]; then
    return 0
  fi
  local backup
  backup="$(cat "$STATE_DIR/last-db-backup")"
  if [ ! -f "$backup" ]; then
    return 0
  fi
  require_cmd sqlite3
  rm -f "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm" "$DB_PATH-journal"
  sqlite3 "$backup" ".backup '$DB_PATH'"
  chmod 600 "$DB_PATH" || true
  log "restored database from $backup"
}

activate_release() {
  local id="$1"
  local dest="$RELEASES_DIR/$id"
  [ -d "$dest" ] || die "release not found: $dest"
  mkdir -p "$STATE_DIR"
  load_db_path
  migrate_directory_install

  local prev
  prev="$(active_release_path)"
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
  ln -sfn "$dest" "$ACTIVE_LINK"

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

  if [ "${VPN_MANAGER_RELEASE_TEST_MODE:-}" != "1" ]; then
    if systemctl is-active vpn-manager.service >/dev/null 2>&1; then
      systemctl stop vpn-manager.service
    fi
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

  ln -sfn "$prev" "$ACTIVE_LINK"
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
  local active prev
  active="$(active_release_path || true)"
  prev="$(previous_release_path || true)"
  mapfile -t dirs < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -V)
  local protected=()
  [ -n "$active" ] && protected+=("$active")
  [ -n "$prev" ] && protected+=("$prev")
  local total=${#dirs[@]}
  local drop=$((total - KEEP_RELEASES))
  if [ "$drop" -le 0 ]; then
    return 0
  fi
  local i name path full
  for ((i=0; i<total && drop>0; i++)); do
    name="${dirs[$i]}"
    full="$RELEASES_DIR/$name"
    for p in "${protected[@]}"; do
      if [ "$full" = "$p" ]; then
        full=""
        break
      fi
    done
    [ -z "$full" ] && continue
    rm -rf "$full"
    log "pruned $name"
    drop=$((drop - 1))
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