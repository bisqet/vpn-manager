#!/usr/bin/env python3
"""Compare subscription vision outbound to sing-box vless-vision-in sidecar (docker vision e2e)."""
from __future__ import annotations

import glob
import json
import os
import subprocess
import sys


def _reality_public_from_private_b64(private_b64: str) -> str:
    try:
        out = subprocess.check_output(
            ["/usr/local/bin/xray", "x25519", "-i", private_b64],
            text=True,
            stderr=subprocess.STDOUT,
        )
    except (subprocess.CalledProcessError, FileNotFoundError) as e:
        raise SystemExit(f"xray x25519 failed: {e}") from e
    for line in out.splitlines():
        low = line.lower()
        if "public" in low and ":" in line:
            return line.split(":", 1)[1].strip()
    for line in out.splitlines():
        low = line.lower()
        if "password" in low and ":" in line:
            return line.split(":", 1)[1].strip()
    raise SystemExit(f"could not parse xray x25519 public key from: {out[:300]!r}")


def _find_sidecar_config() -> str:
    candidates = ["/opt/vpn-manager/test-vless-vision/config.json"]
    candidates.extend(sorted(glob.glob("/opt/vpn-manager/sidecars/*/vless-vision/config.json")))
    for path in candidates:
        if os.path.isfile(path):
            return path
    raise SystemExit("sing-box vision sidecar config not found")


def main() -> None:
    sub_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/pre-sub.json"
    raw = json.load(open(sub_path))
    client = raw[0] if isinstance(raw, list) else raw
    vision = next((o for o in client.get("outbounds", []) if o.get("tag") == "vision"), None)
    if not vision:
        raise SystemExit("subscription missing vision outbound")
    rs = (vision.get("streamSettings") or {}).get("realitySettings") or {}
    if not rs.get("publicKey"):
        raise SystemExit(
            "subscription vision outbound missing realitySettings (publicKey/sni/shortId); entry sub out of sync with exit artifacts",
        )
    sub_sni = (rs.get("serverName") or "").strip()
    sub_sid = (rs.get("shortId") or "").strip()
    sub_pk = (rs.get("publicKey") or "").strip()
    vnext = ((vision.get("settings") or {}).get("vnext") or [{}])[0]
    sub_port = vnext.get("port")
    users = vnext.get("users") or [{}]
    sub_flow = (users[0].get("flow") or "").strip()
    sub_uuid = (users[0].get("id") or "").strip().lower()

    cfg_path = _find_sidecar_config()
    cfg = json.load(open(cfg_path))
    inb = next((i for i in cfg.get("inbounds", []) if i.get("tag") == "vless-vision-in"), None)
    if not inb:
        raise SystemExit(f"vless-vision-in missing in {cfg_path}")
    srv_port = inb.get("listen_port")
    tls = inb.get("tls") or {}
    srv_sni = (tls.get("server_name") or "").strip()
    re = tls.get("reality") or {}
    priv = (re.get("private_key") or "").strip()
    short_ids = re.get("short_id") or []
    srv_sid = (short_ids[0] if short_ids else "").strip()
    sb_users = inb.get("users") or []
    srv_user = next(
        (u for u in sb_users if (u.get("uuid") or "").strip().lower() == sub_uuid),
        None,
    )
    if not srv_user:
        known = ", ".join((u.get("uuid") or "")[:8] for u in sb_users[:5])
        raise SystemExit(
            f"sidecar vless-vision-in has no user for subscription uuid {sub_uuid} (users={known})",
        )
    srv_flow = (srv_user.get("flow") or "").strip()
    srv_uuid = (srv_user.get("uuid") or "").strip().lower()
    if not priv:
        raise SystemExit("sidecar reality private_key missing")
    srv_pk = _reality_public_from_private_b64(priv)

    errors: list[str] = []
    if sub_port != srv_port:
        errors.append(f"port sub={sub_port!r} srv={srv_port!r}")
    if sub_sni.lower() != srv_sni.lower():
        errors.append(f"sni sub={sub_sni!r} srv={srv_sni!r}")
    if sub_sid.lower() != srv_sid.lower():
        errors.append(f"sid sub={sub_sid!r} srv={srv_sid!r}")
    if sub_pk != srv_pk:
        errors.append(f"pbk mismatch sub={sub_pk[:16]!r} srv={srv_pk[:16]!r}")
    if sub_flow.lower() != srv_flow.lower():
        errors.append(f"flow sub={sub_flow!r} srv={srv_flow!r}")
    if sub_uuid and srv_uuid and sub_uuid != srv_uuid:
        errors.append(f"uuid sub={sub_uuid} srv={srv_uuid}")
    if errors:
        raise SystemExit("; ".join(errors))
    print(f"vision_sub_singbox_ok cfg={cfg_path}")


if __name__ == "__main__":
    main()