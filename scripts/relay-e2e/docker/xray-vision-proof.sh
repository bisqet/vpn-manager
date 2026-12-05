#!/usr/bin/env bash
set -euo pipefail
TOKEN="${XRAY_PROOF_TOKEN:?}"
ENTRY_HTTPS="${XRAY_ENTRY_HTTPS:-https://172.30.0.10:8443}"

curl -fsSk -A v2rayN/6.42 "${ENTRY_HTTPS}/sub/${TOKEN}" -o /tmp/xray-sub.json
export XRAY_PROOF_TOKEN
python3 - <<'PY'
import json
import os

cfg = json.load(open("/tmp/xray-sub.json"))
client = cfg[0] if isinstance(cfg, list) else cfg
client["inbounds"] = [{"tag": "socks-in", "port": 10808, "listen": "127.0.0.1", "protocol": "socks"}]
out = [o for o in client.get("outbounds", []) if o.get("tag") == "vision"]
if not out:
    raise SystemExit("missing vision outbound")
client["outbounds"] = out + [{"tag": "direct", "protocol": "freedom"}]
client["routing"] = {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "vision"}]}
open("/tmp/xray-vision.json", "w").write(json.dumps(client))
PY

pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true
xray run -c /tmp/xray-vision.json >/tmp/xray-vision.log 2>&1 &
sleep 5
curl -fsS --max-time 15 -x socks5h://127.0.0.1:10808 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER