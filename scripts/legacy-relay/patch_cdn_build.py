#!/usr/bin/env python3
"""Patch legacy build.py to emit CDN Xray profiles (used by install-cdn-xray-profile.sh)."""
from __future__ import annotations

import argparse
import os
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

        logging.getLogger(__name__).warning("cdn xray profile skipped: %s", type(_exc).__name__)
        return [px]
"""

ADD_LINE_RE = re.compile(
    r'^(\s*)add\(f"\{t\}/xray\.json",\s*json\.dumps\(\[px\],\s*ensure_ascii=False\)\.encode\(\)\)\s*$',
    re.MULTILINE,
)
PATCHED_ADD_LINE_RE = re.compile(
    r'^(\s*)add\(f"\{t\}/xray\.json",\s*json\.dumps\(_cdn_xray_profiles\(px, u\), ensure_ascii=False\)\.encode\(\)\)\s*$',
    re.MULTILINE,
)


def _is_add_line_patched(text: str) -> bool:
    return PATCHED_ADD_LINE_RE.search(text) is not None


def _validate_cdn_link_present(text: str) -> None:
    if "cdn_link(" not in text:
        raise SystemExit("error: cdn_link not found in build.py")


def _helper_block() -> str:
    return f"{MARKER}\n{HELPER}\n"


def _find_helper_insert_index(text: str, match_start: int) -> int:
    line_start = 0
    lines: list[str] = []
    line_starts: list[int] = []
    for raw in text.splitlines(keepends=True):
        line_starts.append(line_start)
        lines.append(raw.rstrip("\r\n"))
        line_start += len(raw)
    match_line = 0
    for i, start in enumerate(line_starts):
        if start <= match_start:
            match_line = i
    def_line_idx: int | None = None
    for i in range(match_line, -1, -1):
        line = lines[i]
        if (line.startswith("def ") or line.startswith("async def ")) and not line[:1].isspace():
            def_line_idx = i
            break
    if def_line_idx is None:
        raise SystemExit("error: no enclosing top-level def before xray.json add() line")
    insert_idx = def_line_idx
    while insert_idx > 0 and lines[insert_idx - 1].startswith("@"):
        insert_idx -= 1
    return line_starts[insert_idx]


def _insert_helper(text: str) -> str:
    if MARKER in text:
        return text
    insert_at: int | None = None
    for match in ADD_LINE_RE.finditer(text):
        insert_at = _find_helper_insert_index(text, match.start())
        break
    if insert_at is None:
        raise SystemExit("error: expected xray.json add() line not found")
    block = _helper_block()
    return text[:insert_at] + block + text[insert_at:]


def _replace_add_line(text: str) -> str:
    def repl(m: re.Match[str]) -> str:
        indent = m.group(1)
        return (
            f'{indent}add(f"{{t}}/xray.json", '
            f"json.dumps(_cdn_xray_profiles(px, u), ensure_ascii=False).encode())"
        )

    new_text, n = ADD_LINE_RE.subn(repl, text, count=1)
    if n != 1:
        raise SystemExit("error: expected xray.json add() line not found")
    return new_text


def _restore_add_line(text: str) -> str:
    def repl(m: re.Match[str]) -> str:
        indent = m.group(1)
        return (
            f'{indent}add(f"{{t}}/xray.json",'
            f"json.dumps([px],ensure_ascii=False).encode())"
        )

    new_text, n = PATCHED_ADD_LINE_RE.subn(repl, text, count=1)
    if n != 1:
        raise SystemExit("error: patched xray.json add() line not found during unpatch")
    return new_text


def _remove_helper_block(text: str) -> str:
    block = _helper_block()
    if block not in text:
        raise SystemExit("error: cdn xray helper block not found during unpatch")
    return text.replace(block, "", 1)


def _validate_syntax(text: str, path: Path) -> None:
    try:
        compile(text, str(path), "exec")
    except SyntaxError as exc:
        raise SystemExit(f"error: syntax error in {path.name}: {exc}") from exc


def patch_text(text: str) -> str:
    _validate_cdn_link_present(text)
    if _is_add_line_patched(text):
        return text
    if MARKER in text:
        return _replace_add_line(text)
    text = _insert_helper(text)
    return _replace_add_line(text)


def unpatch_text(text: str) -> str:
    if not _is_add_line_patched(text) and MARKER not in text:
        return text
    if MARKER in text:
        text = _remove_helper_block(text)
    if _is_add_line_patched(text):
        text = _restore_add_line(text)
    if "_cdn_xray_profiles" in text:
        raise SystemExit("error: unpatch left _cdn_xray_profiles references")
    return text


def _atomic_write_preserve(path: Path, text: str) -> None:
    st = path.stat()
    tmp = path.with_name(f"{path.name}.legacy-relay.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.chmod(tmp, st.st_mode)
    try:
        os.chown(tmp, st.st_uid, st.st_gid)
    except OSError:
        pass
    tmp.replace(path)


def cmd_dry_run(build_path: Path) -> int:
    original = build_path.read_bytes()
    original_text = original.decode("utf-8")
    try:
        patched = patch_text(original_text)
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        return 2 if "cdn_link" in str(exc) else 3
    if patched.encode("utf-8") == original:
        print("already-patched")
        return 0
    _validate_syntax(original_text, build_path)
    _validate_syntax(patched, build_path)
    print("would-patch")
    return 0


def cmd_apply(build_path: Path, backup_path: Path | None) -> int:
    original_bytes = build_path.read_bytes()
    original_text = original_bytes.decode("utf-8")
    already_patched = _is_add_line_patched(original_text)

    try:
        patched_text = patch_text(original_text)
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        return 3

    if patched_text.encode("utf-8") == original_bytes:
        print("already-patched")
        return 0

    _validate_syntax(patched_text, build_path)

    backup_file = backup_path or build_path.with_name(build_path.name + BACKUP_SUFFIX)
    if not already_patched and not backup_file.exists():
        st = build_path.stat()
        backup_file.write_bytes(original_bytes)
        try:
            os.chmod(backup_file, st.st_mode)
        except OSError:
            os.chmod(backup_file, 0o600)

    _atomic_write_preserve(build_path, patched_text)
    print("patched")
    return 0


def cmd_unpatch(build_path: Path, backup_path: Path | None) -> int:
    backup_file = backup_path or build_path.with_name(build_path.name + BACKUP_SUFFIX)
    current = build_path.read_text(encoding="utf-8")
    if not _is_add_line_patched(current) and MARKER not in current and "_cdn_xray_profiles" not in current:
        print("not-patched")
        return 0

    try:
        restored = unpatch_text(current)
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        return 1

    _validate_syntax(restored, build_path)
    if "_cdn_xray_profiles" in restored:
        print("error: unpatch would leave _cdn_xray_profiles references", file=sys.stderr)
        return 1

    _atomic_write_preserve(build_path, restored)
    if backup_file.is_file():
        backup_file.unlink()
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