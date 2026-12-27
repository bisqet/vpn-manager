#!/usr/bin/env bash
# Copy cdn_xray_profile.py beside legacy build.py and patch xray.json emission.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

PATCH_PY="${SCRIPT_DIR}/patch_cdn_build.py"
BACKUP_SUFFIX=".vpnmgr-legacy-relay.bak"

usage() {
  cat <<'EOF'
Usage:
  install-cdn-xray-profile.sh <directory-containing-build.py>
  install-cdn-xray-profile.sh --uninstall <directory-containing-build.py>
  install-cdn-xray-profile.sh --dry-run <directory-containing-build.py>

Idempotently copies cdn_xray_profile.py next to build.py and patches the xray.json
add() call via module-level _cdn_xray_profiles(px, u).
EOF
}

cmd_install() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  local module_dst="${target_dir}/cdn_xray_profile.py"
  local backup_path="${build_py}${BACKUP_SUFFIX}"
  if [[ ! -f "$build_py" ]]; then
    echo "error: build.py not found in ${target_dir}" >&2
    exit 1
  fi

  local had_module=0 module_backup=""
  local had_build_backup=0
  if [[ -f "$module_dst" ]]; then
    had_module=1
    module_backup="$(legacy_relay_stage_backup "$module_dst")"
  fi
  [[ -f "$backup_path" ]] && had_build_backup=1

  cleanup_failed_fresh_install() {
    if ((had_module == 0)); then
      rm -f "$module_dst"
    else
      legacy_relay_restore_backup "$module_dst" "$module_backup"
      legacy_relay_remove_backup "$module_backup"
    fi
    if ((had_build_backup == 0)); then
      rm -f "$backup_path"
    fi
  }

  legacy_relay_copy_preserving_ref "${SCRIPT_DIR}/cdn_xray_profile.py" "$module_dst" "$build_py"
  if ! python3 "$PATCH_PY" "$build_py" --backup "$backup_path"; then
    echo "error: failed to patch build.py" >&2
    cleanup_failed_fresh_install
    exit 1
  fi
  if [[ -n "$module_backup" ]]; then
    legacy_relay_remove_backup "$module_backup"
  fi
  echo "patched; installed cdn_xray_profile.py -> ${module_dst}"
}

cmd_dry_run() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  if [[ ! -f "$build_py" ]]; then
    echo "error: build.py not found" >&2
    exit 1
  fi
  python3 "$PATCH_PY" "$build_py" --dry-run
}

cmd_uninstall() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  local module_dst="${target_dir}/cdn_xray_profile.py"
  local backup_path="${build_py}${BACKUP_SUFFIX}"
  if [[ ! -f "$build_py" ]]; then
    echo "error: build.py not found" >&2
    exit 1
  fi
  if ! python3 "$PATCH_PY" "$build_py" --unpatch --backup "$backup_path"; then
    echo "error: failed to restore build.py; leaving ${module_dst}" >&2
    exit 1
  fi
  rm -f "$module_dst"
  echo "Removed CDN xray profile hook from ${target_dir}"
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
    --uninstall)
      shift
      [[ $# -ge 1 ]] || {
        usage >&2
        exit 1
      }
      cmd_uninstall "$1"
      ;;
    --dry-run)
      shift
      [[ $# -ge 1 ]] || {
        usage >&2
        exit 1
      }
      cmd_dry_run "$1"
      ;;
    *)
      cmd_install "$1"
      ;;
  esac
}

main "$@"