import json


def cdn_link(user):
    return (
        "vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@cdn.example.test:443?"
        "type=xhttp&security=tls&encryption=none&sni=cdn.example.test&fp=chrome&alpn=h2&"
        "path=%2Fassets%2Fv2%2Ffeed&mode=auto&host=cdn.example.test#CDN%20fallback"
    )


def build_px():
    return {
        "remarks": "auto",
        "outbounds": [
            {"tag": "direct", "protocol": "freedom"},
            {"tag": "block", "protocol": "blackhole"},
        ],
        "routing": {"domainStrategy": "AsIs", "rules": []},
        "inbounds": [],
    }


def emit_bundle(users, t="bundle"):
    px = build_px()
    for u in users:
        with open("/dev/null") as _sink:
            add(f"{t}/xray.json",json.dumps([px],ensure_ascii=False).encode())


def add(path, payload):
    global LAST
    LAST = (path, payload)


LAST = None