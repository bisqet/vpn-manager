#!/usr/bin/env bash
# Copy cdn_xray_profile.py beside legacy build.py and patch xray.json emission.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/idempotent.sh
source "${SCRIPT_DIR}/lib/idempotent.sh"

EXPECTED_LINE='add(f"{t}/xray.json",json.dumps([px],ensure_ascii=False).encode())'

usage() {
  cat <<'EOF'
Usage:
  install-cdn-xray-profile.sh <directory-containing-build.py>
  install-cdn-xray-profile.sh --uninstall <directory-containing-build.py>
  install-cdn-xray-profile.sh --dry-run <directory-containing-build.py>

Idempotently copies cdn_xray_profile.py next to build.py and patches the xray.json
add() call to append the CDN profile when cdn_link(u) succeeds.
EOF
}

apply_patch_python() {
  local build_py="$1"
  python3 - "$build_py" <<'PY'
import sys
from pathlib import Path

build_path = Path(sys.argv[1])
text = build_path.read_text(encoding="utf-8")
needle = 'add(f"{t}/xray.json",json.dumps([px],ensure_ascii=False).encode())'
marker = "# vpn-manager legacy-relay cdn xray patch"
if marker in text:
    print("already-patched")
    sys.exit(0)
if "def cdn_link(" not in text and "cdn_link(" not in text:
    print("error: cdn_link not found in build.py", file=sys.stderr)
    sys.exit(2)
if needle not in text:
    print("error: expected xray.json add() line not found", file=sys.stderr)
    sys.exit(3)

replacement = f'''# vpn-manager legacy-relay cdn xray patch
    from urllib.parse import unquote as _cdn_unquote
    _cdn_vless = cdn_link(u)
    _cdn_remarks = _cdn_unquote(_cdn_vless.split("#", 1)[1]) if "#" in _cdn_vless else "CDN"
    try:
        from cdn_xray_profile import build_cdn_xray_profile
        _cdn_profile = build_cdn_xray_profile(px, _cdn_vless, _cdn_remarks)
        add(f"{{t}}/xray.json", json.dumps([px, _cdn_profile], ensure_ascii=False).encode())
    except Exception as _cdn_exc:
        import logging as _cdn_logging
        _cdn_logging.getLogger(__name__).exception("cdn xray profile skipped: %s", _cdn_exc)
        {needle}'''

text = text.replace(needle, replacement, 1)
build_path.write_text(text, encoding="utf-8")
print("patched")
PY
}

remove_patch_python() {
  local build_py="$1"
  python3 - "$build_py" <<'PY'
import re
import sys
from pathlib import Path

build_path = Path(sys.argv[1])
text = build_path.read_text(encoding="utf-8")
marker = "# vpn-manager legacy-relay cdn xray patch"
if marker not in text:
    print("not-patched")
    sys.exit(0)
pattern = re.compile(
    r"    # vpn-manager legacy-relay cdn xray patch\n"
    r"    from urllib\.parse import unquote as _cdn_unquote\n"
    r"    _cdn_vless = cdn_link\(u\)\n"
    r"    _cdn_remarks = _cdn_unquote\(_cdn_vless\.split\(\"#\", 1\)\[1\]\) if \"#\" in _cdn_vless else \"CDN\"\n"
    r"    try:\n"
    r"        from cdn_xray_profile import build_cdn_xray_profile\n"
    r"        _cdn_profile = build_cdn_xray_profile\(px, _cdn_vless, _cdn_remarks\)\n"
    r"        add\(f\"\{t\}/xray\.json\", json\.dumps\(\[px, _cdn_profile\], ensure_ascii=False\)\.encode\(\)\)\n"
    r"    except Exception as _cdn_exc:\n"
    r"        import logging as _cdn_logging\n"
    r"        _cdn_logging\.getLogger\(__name__\)\.exception\(\"cdn xray profile skipped: %s\", _cdn_exc\)\n"
    r'        add\(f"\{t\}/xray\.json",json\.dumps\(\[px\],ensure_ascii=False\)\.encode\(\)\)',
    re.MULTILINE,
)
new_text, count = pattern.subn(
    'add(f"{t}/xray.json",json.dumps([px],ensure_ascii=False).encode())',
    text,
    count=1,
)
if count != 1:
    print("error: could not remove patch block", file=sys.stderr)
    sys.exit(1)
build_path.write_text(new_text, encoding="utf-8")
print("unpatched")
PY
}

cmd_install() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  local module_dst="${target_dir}/cdn_xray_profile.py"
  if [[ ! -f "$build_py" ]]; then
    echo "error: build.py not found in ${target_dir}" >&2
    exit 1
  fi
  local build_backup="" module_backup=""
  if [[ -f "$build_py" ]]; then
    build_backup="$(legacy_relay_backup_file "$build_py")"
  fi
  if [[ -f "$module_dst" ]]; then
    module_backup="$(legacy_relay_backup_file "$module_dst")"
  fi

  rollback() {
    legacy_relay_restore_backup "$build_py" "$build_backup"
    legacy_relay_restore_backup "$module_dst" "$module_backup"
  }
  trap rollback ERR

  cp -a "${SCRIPT_DIR}/cdn_xray_profile.py" "$module_dst"
  local patch_result
  patch_result="$(apply_patch_python "$build_py")"
  if ! python3 -m py_compile "$build_py"; then
    echo "error: patched build.py failed py_compile" >&2
    rollback
    exit 1
  fi
  trap - ERR
  echo "${patch_result}; installed cdn_xray_profile.py -> ${module_dst}"
}

cmd_dry_run() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  if [[ ! -f "$build_py" ]]; then
    echo "error: build.py not found" >&2
    exit 1
  fi
  apply_patch_python "$build_py"
}

cmd_uninstall() {
  local target_dir="$1"
  local build_py="${target_dir}/build.py"
  local module_dst="${target_dir}/cdn_xray_profile.py"
  if [[ -f "$build_py" ]]; then
    remove_patch_python "$build_py" || true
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