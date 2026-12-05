#!/usr/bin/env bash
set -euo pipefail
test -f /tmp/xray-sub.json

python3 - <<'PY'
import json

cfg = json.load(open("/tmp/xray-sub.json"))
client = cfg[0] if isinstance(cfg, list) else cfg
ob = None
for o in client.get("outbounds", []):
    ss = o.get("streamSettings") or {}
    if ss.get("network") == "xhttp":
        ob = [o]
        break
if not ob:
    raise SystemExit("no xhttp outbound in subscription")
client["inbounds"] = [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}]
client["outbounds"] = ob
client["routing"] = {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": ob[0]["tag"]}]}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(client))
PY

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json >/tmp/xray-xhttp.log 2>&1 &
sleep 5
curl -fsS --max-time 15 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER