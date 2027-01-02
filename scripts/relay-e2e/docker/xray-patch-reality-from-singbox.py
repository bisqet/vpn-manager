#!/usr/bin/env python3
"""Patch xray client vision outbound REALITY params from sing-box vless-vision-in sidecar."""
from __future__ import annotations

import json
import subprocess
import sys


def _reality_public_from_private_b64(private_b64: str) -> str:
    out = subprocess.check_output(
        ["/usr/local/bin/xray", "x25519", "-i", private_b64],
        text=True,
        stderr=subprocess.STDOUT,
    )
    for line in out.splitlines():
        low = line.lower()
        if "public" in low and ":" in line:
            return line.split(":", 1)[1].strip()
    for line in out.splitlines():
        low = line.lower()
        if "password" in low and ":" in line:
            return line.split(":", 1)[1].strip()
    raise SystemExit(f"could not parse xray x25519 public key from: {out[:300]!r}")


def main() -> None:
    client_path, singbox_path = sys.argv[1:3]
    outbound_tag = sys.argv[3] if len(sys.argv) > 3 else "vision"
    raw = json.load(open(client_path))
    client = raw[0] if isinstance(raw, list) else raw
    cfg = json.load(open(singbox_path))
    inb = next((i for i in cfg.get("inbounds", []) if i.get("tag") == "vless-vision-in"), None)
    if not inb:
        raise SystemExit(f"vless-vision-in missing in {singbox_path}")
    tls = inb.get("tls") or {}
    srv_sni = (tls.get("server_name") or "yahoo.com").strip()
    re = tls.get("reality") or {}
    priv = (re.get("private_key") or "").strip()
    short_ids = re.get("short_id") or []
    srv_sid = (short_ids[0] if short_ids else "").strip()
    if not priv:
        raise SystemExit("sidecar reality private_key missing")
    srv_pk = _reality_public_from_private_b64(priv)
    outbounds = client.get("outbounds") or []
    ob = next((o for o in outbounds if o.get("tag") == outbound_tag), None)
    if not ob:
        raise SystemExit(f"no outbound {outbound_tag!r} in client config")
    ob["streamSettings"] = {
        "network": "tcp",
        "security": "reality",
        "realitySettings": {
            "serverName": srv_sni,
            "fingerprint": "chrome",
            "publicKey": srv_pk,
            "shortId": srv_sid,
        },
    }
    open(client_path, "w").write(json.dumps(client))


if __name__ == "__main__":
    main()