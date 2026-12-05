#!/usr/bin/env python3
"""Patch xray client outbounds with REALITY params from exit e2e server config."""
from __future__ import annotations

import json
import sys


def _reality_client_settings(inbound: dict) -> dict:
    ss = inbound.get("streamSettings") or {}
    if isinstance(ss, str):
        ss = json.loads(ss)
    rs = ss.get("realitySettings") or {}
    settings = rs.get("settings") or {}
    public_key = settings.get("publicKey") or rs.get("publicKey")
    if not public_key:
        raise SystemExit(f"no publicKey in inbound {inbound.get('tag')!r}")
    sni = (rs.get("serverNames") or [None])[0] or "yahoo.com"
    short_id = (rs.get("shortIds") or [""])[0]
    network = ss.get("network") or "tcp"
    out = {
        "network": network,
        "security": "reality",
        "realitySettings": {
            "serverName": sni,
            "fingerprint": "chrome",
            "publicKey": public_key,
            "shortId": short_id,
        },
    }
    if network == "xhttp":
        out["xhttpSettings"] = dict(ss.get("xhttpSettings") or {})
        out["xhttpSettings"].setdefault("path", "/")
        out["xhttpSettings"].setdefault("host", sni)
        out["xhttpSettings"].setdefault("mode", "auto")
    return out


def main() -> None:
    client_path, server_path, outbound_tag = sys.argv[1:4]
    raw = json.load(open(client_path))
    client = raw[0] if isinstance(raw, list) else raw
    server = json.load(open(server_path))
    tag_by_outbound = {
        "vision": "relay-vision",
        "xhttp": "relay-xhttp",
        "relay-xhttp": "relay-xhttp",
        "relay-h3": "relay-h3",
    }
    server_tag = tag_by_outbound.get(outbound_tag, outbound_tag)
    inbound = next((i for i in server.get("inbounds", []) if i.get("tag") == server_tag), None)
    if not inbound:
        raise SystemExit(f"no inbound {server_tag!r} in server config")
    outbounds = client.get("outbounds") or []
    client_tags = [outbound_tag, "xhttp"]
    ob = next((o for o in outbounds if o.get("tag") in client_tags), None)
    if not ob:
        if outbound_tag in ("xhttp", "relay-h3", "relay-xhttp"):
            for o in outbounds:
                if (o.get("streamSettings") or {}).get("network") == "xhttp":
                    ob = o
                    break
        if not ob:
            raise SystemExit(f"no outbound {outbound_tag!r} in client config")
    stream = _reality_client_settings(inbound)
    ob["streamSettings"] = stream
    if stream.get("network") == "xhttp":
        vn = ((ob.get("settings") or {}).get("vnext") or [{}])[0]
        addr, port = vn.get("address"), vn.get("port")
        if addr and port:
            ob["downloadSettings"] = {"address": addr, "port": port, **stream}
    open(client_path, "w").write(json.dumps(client))


if __name__ == "__main__":
    main()