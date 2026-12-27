#!/usr/bin/env python3
"""Patch legacy build.py to emit CDN Xray profiles (used by install-cdn-xray-profile.sh)."""
from __future__ import annotations

import argparse
import py_compile
import re
import sys
from pathlib import Path

MARKER = "# vpn-manager legacy-relay cdn xray patch"
BACKUP_SUFFIX = ".vpnmgr-legacy-relay.bak"

HELPER = """def _cdn_xray_profiles(px, u):
    try:
        from urllib.parse import unquote
        from cdn_xray_profile import build_cdn_xray_profile

        _link = cdn_link(u)
        _remarks = unquote(_link.split("#", 1)[1]) if "#" in _link else "CDN"
        return [px, build_cdn_xray_profile(px, _link, _remarks)]
    except Exception as _exc:
        import logging

        logging.getLogger(__name__).exception("cdn xray profile skipped: %s", type(_exc).__name__)
        return [px]
"""

ADD_LINE_RE = re.compile(
    r'^(\s*)add\(f"\{t\}/xray\.json",\s*json\.dumps\(\[px\],\s*ensure_ascii=False\)\.encode\(\)\)\s*$',
    re.MULTILINE,
)


def _validate_cdn_link_present(text: str) -> None:
    if "cdn_link(" not in text:
        raise SystemExit("error: cdn_link not found in build.py")


def _insert_helper(text: str) -> str:
    if MARKER in text:
        return text
    insert_at = 0
    for match in ADD_LINE_RE.finditer(text):
        before = text[: match.start()]
        lines = before.splitlines(keepends=True)
        line_starts: list[int] = []
        pos = 0
        for part in lines:
            line_starts.append(pos)
            pos += len(part)
        logical = before.splitlines()
        for i in range(len(logical) - 1, -1, -1):
            line = logical[i]
            if line.startswith("def ") or line.startswith("async def "):
                insert_at = line_starts[i]
                break
        break
    block = f"{MARKER}\n{HELPER}\n"
    return text[:insert_at] + block + text[insert_at:]


def _replace_add_line(text: str) -> tuple[str, bool]:
    def repl(m: re.Match[str]) -> str:
        indent = m.group(1)
        return (
            f'{indent}add(f"{{t}}/xray.json", '
            f"json.dumps(_cdn_xray_profiles(px, u), ensure_ascii=False).encode())"
        )

    new_text, n = ADD_LINE_RE.subn(repl, text, count=1)
    if n != 1:
        raise SystemExit("error: expected xray.json add() line not found")
    return new_text, True


def patch_text(text: str) -> str:
    _validate_cdn_link_present(text)
    if "_cdn_xray_profiles(px, u)" in text and MARKER in text:
        return text
    text = _insert_helper(text)
    text, _ = _replace_add_line(text)
    return text


def cmd_dry_run(build_path: Path) -> int:
    original = build_path.read_bytes()
    try:
        patched = patch_text(original.decode("utf-8"))
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        return 2 if "cdn_link" in str(exc) else 3
    if patched.encode("utf-8") == original:
        print("already-patched")
        return 0
    py_compile.compile(build_path)  # syntax of original
    tmp = build_path.with_suffix(".py.legacy-relay-dry-run.tmp")
    tmp.write_text(patched, encoding="utf-8")
    try:
        py_compile.compile(str(tmp), doraise=True)
    finally:
        tmp.unlink(missing_ok=True)
    print("would-patch")
    return 0


def cmd_apply(build_path: Path, backup_path: Path | None) -> int:
    original_bytes = build_path.read_bytes()
    backup_file = backup_path or build_path.with_name(build_path.name + BACKUP_SUFFIX)
    if not backup_file.exists():
        backup_file.write_bytes(original_bytes)

    try:
        patched = patch_text(original_bytes.decode("utf-8"))
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        return 3

    if patched.encode("utf-8") == original_bytes:
        print("already-patched")
        return 0

    tmp = build_path.with_suffix(".py.legacy-relay-patch.tmp")
    tmp.write_text(patched, encoding="utf-8")
    try:
        py_compile.compile(str(tmp), doraise=True)
    except py_compile.PyCompileError:
        tmp.unlink(missing_ok=True)
        print("error: patched build.py failed py_compile", file=sys.stderr)
        return 1

    mode = build_path.stat().st_mode
    legacy_relay_replace = tmp.read_bytes()
    tmp.replace(build_path)
    build_path.chmod(mode & 0o777)
    print("patched")
    return 0


def cmd_unpatch(build_path: Path, backup_path: Path | None) -> int:
    backup_file = backup_path or build_path.with_name(build_path.name + BACKUP_SUFFIX)
    text = build_path.read_text(encoding="utf-8")
    if MARKER not in text and "_cdn_xray_profiles" not in text:
        print("not-patched")
        return 0
    if not backup_file.is_file():
        print("error: patched build.py but byte backup is missing", file=sys.stderr)
        return 1
    build_path.write_bytes(backup_file.read_bytes())
    print("unpatched")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("build_py", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--unpatch", action="store_true")
    parser.add_argument("--backup", type=Path, default=None)
    args = parser.parse_args()
    if not args.build_py.is_file():
        print("error: build.py not found", file=sys.stderr)
        return 1
    if args.dry_run:
        return cmd_dry_run(args.build_py)
    if args.unpatch:
        return cmd_unpatch(args.build_py, args.backup)
    return cmd_apply(args.build_py, args.backup)


if __name__ == "__main__":
    raise SystemExit(main())