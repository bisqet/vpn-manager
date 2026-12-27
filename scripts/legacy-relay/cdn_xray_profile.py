"""Build a standalone CDN Xray JSON profile from a base auto-failover config and VLESS link."""
from __future__ import annotations

import json
import copy
import urllib.parse
from typing import Any


def _parse_vless_uri(link: str) -> dict[str, Any]:
    raw = link.strip()
    if not raw.startswith("vless://"):
        raise ValueError("expected vless:// URI")
    rest = raw[len("vless://") :]
    fragment = ""
    if "#" in rest:
        rest, fragment = rest.split("#", 1)
    query = ""
    if "?" in rest:
        authority, query = rest.split("?", 1)
    else:
        authority = rest
    if "@" not in authority:
        raise ValueError("missing uuid@host in vless URI")
    uuid_part, hostport = authority.split("@", 1)
    if not uuid_part:
        raise ValueError("missing uuid")
    if hostport.startswith("["):
        end = hostport.index("]")
        host = hostport[1:end]
        port_part = hostport[end + 1 :]
        if not port_part.startswith(":"):
            raise ValueError("missing port for IPv6 host")
        port = int(port_part[1:])
    else:
        host, port_s = hostport.rsplit(":", 1)
        port = int(port_s)
    params = urllib.parse.parse_qs(query, keep_blank_values=True)
    flat = {k: (v[0] if v else "") for k, v in params.items()}

    net_type = flat.get("type", "tcp")
    if net_type != "xhttp":
        raise ValueError(f"unsupported transport type: {net_type}")

    return {
        "uuid": uuid_part,
        "host": host,
        "port": port,
        "encryption": flat.get("encryption", "none"),
        "security": flat.get("security", "tls"),
        "sni": flat.get("sni", host),
        "fp": flat.get("fp", "chrome"),
        "alpn": flat.get("alpn", ""),
        "xhttp_host": flat.get("host", ""),
        "path": flat.get("path", "/"),
        "mode": flat.get("mode", "auto"),
        "extra": flat.get("extra", ""),
        "fragment": urllib.parse.unquote(fragment),
        "allow_insecure": flat.get("allowInsecure", "") in ("1", "true", "yes"),
    }


def _parse_extra_json(extra: str) -> dict[str, Any] | None:
    if not extra:
        return None
    try:
        parsed = json.loads(extra)
    except json.JSONDecodeError as exc:
        raise ValueError("invalid extra JSON on vless link") from exc
    if not isinstance(parsed, dict):
        raise ValueError("extra must be a JSON object")
    return parsed


def _build_cdn_outbound(parsed: dict[str, Any], remarks: str) -> dict[str, Any]:
    alpn_list = [p.strip() for p in parsed["alpn"].split(",") if p.strip()]
    xhttp: dict[str, Any] = {
        "path": parsed["path"],
        "mode": parsed["mode"],
    }
    if parsed["xhttp_host"]:
        xhttp["host"] = parsed["xhttp_host"]
    extra_obj = _parse_extra_json(parsed["extra"])
    if extra_obj:
        xhttp["extra"] = extra_obj

    stream: dict[str, Any] = {
        "network": "xhttp",
        "security": parsed["security"],
        "xhttpSettings": xhttp,
    }
    if parsed["security"] == "tls":
        tls: dict[str, Any] = {"serverName": parsed["sni"]}
        if parsed["allow_insecure"]:
            tls["allowInsecure"] = True
        if parsed["fp"]:
            tls["fingerprint"] = parsed["fp"]
        if alpn_list:
            tls["alpn"] = alpn_list
        stream["tlsSettings"] = tls

    return {
        "tag": "proxy",
        "protocol": "vless",
        "settings": {
            "vnext": [
                {
                    "address": parsed["host"],
                    "port": parsed["port"],
                    "users": [{"id": parsed["uuid"], "encryption": parsed["encryption"]}],
                }
            ]
        },
        "streamSettings": stream,
    }


def _kept_system_tags(outbounds: list[dict[str, Any]]) -> set[str]:
    kept: set[str] = set()
    for ob in outbounds:
        tag = ob.get("tag")
        proto = ob.get("protocol")
        if tag and proto in ("freedom", "blackhole"):
            kept.add(tag)
    return kept


def _rewrite_routing(routing: dict[str, Any] | None, kept_tags: set[str]) -> dict[str, Any]:
    base = copy.deepcopy(routing) if routing else {}
    rules = base.get("rules")
    if not isinstance(rules, list):
        rules = []
    new_rules: list[dict[str, Any]] = []
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        r = copy.deepcopy(rule)
        if "balancerTag" in r:
            r.pop("balancerTag", None)
            r["outboundTag"] = "proxy"
        ob_tag = r.get("outboundTag")
        if ob_tag is not None and ob_tag not in kept_tags:
            r["outboundTag"] = "proxy"
        new_rules.append(r)
    base["rules"] = new_rules
    base.pop("balancers", None)
    if "domainStrategy" not in base:
        base["domainStrategy"] = "AsIs"
    return base


def build_cdn_xray_profile(base_config: dict[str, Any], vless_link: str, remarks: str) -> dict[str, Any]:
    """Return a standalone Xray profile dict for CDN fallback (not part of the base balancer)."""
    parsed = _parse_vless_uri(vless_link)
    profile: dict[str, Any] = {}
    skip = {"outbounds", "routing", "observatory", "burstObservatory", "remarks"}
    for key, value in base_config.items():
        if key not in skip:
            profile[key] = copy.deepcopy(value)

    outbounds = base_config.get("outbounds") or []
    if not isinstance(outbounds, list):
        raise ValueError("base_config outbounds must be a list")
    kept_tags = _kept_system_tags(outbounds)
    system_out = [copy.deepcopy(o) for o in outbounds if o.get("tag") in kept_tags]
    cdn_ob = _build_cdn_outbound(parsed, remarks)
    profile["remarks"] = remarks or parsed["fragment"] or "CDN"
    profile["outbounds"] = [cdn_ob, *system_out]
    profile["routing"] = _rewrite_routing(base_config.get("routing"), kept_tags)
    profile.pop("observatory", None)
    profile.pop("burstObservatory", None)
    return profile