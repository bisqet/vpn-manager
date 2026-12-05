#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-xhttp.log ---"; tail -80 /tmp/xray-xhttp.log 2>/dev/null || true' EXIT

TOKEN="${XRAY_PROOF_TOKEN:?}"
ENTRY_HTTPS="${XRAY_ENTRY_HTTPS:-https://172.30.0.10:8443}"
ENTRY="${XRAY_XHTTP_ENTRY:-172.30.0.10}"
PORT="${XRAY_XHTTP_PORT:-42801}"

pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true

for _ in $(seq 1 45); do
  (echo >/dev/tcp/${ENTRY}/${PORT}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/${ENTRY}/${PORT}) 2>/dev/null

curl -fsSk -A v2rayN/6.42 "${ENTRY_HTTPS}/sub/${TOKEN}" -o /tmp/xray-sub.json

python3 - <<PY
import json

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
out = None
for o in client.get("outbounds", []):
    if o.get("tag") == "xhttp" or (o.get("streamSettings") or {}).get("network") == "xhttp":
        out = o
        break
if not out:
    raise SystemExit("no xhttp outbound in subscription")
rs = (out.get("streamSettings") or {}).get("realitySettings") or {}
if not rs.get("publicKey"):
    raise SystemExit("xhttp outbound missing reality publicKey in subscription")

vnext = (out.get("settings") or {}).get("vnext") or []
if vnext:
    vnext[0]["address"] = "${ENTRY}"
    vnext[0]["port"] = int("${PORT}")
    for u in vnext[0].get("users") or []:
        u["flow"] = "xtls-rprx-vision"

mini = {
    "log": {"loglevel": "warning"},
    "inbounds": [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": [out, {"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": out.get("tag", "xhttp")}]},
}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(mini))
PY

if ! python3 -c "
import json
o=next(x for x in json.load(open('/tmp/xray-xhttp.json'))['outbounds'] if (x.get('streamSettings') or {}).get('network')=='xhttp')
exit(0 if (o.get('streamSettings') or {}).get('realitySettings', {}).get('publicKey') else 1)
" 2>/dev/null; then
  python3 /docker/xray-patch-reality-outbound.py /tmp/xray-xhttp.json /usr/local/etc/xray/e2e-config.json relay-xhttp
fi

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json -test
: > /tmp/xray-xhttp.log
xray run -c /tmp/xray-xhttp.json >>/tmp/xray-xhttp.log 2>&1 &
sleep 12
curl -fsS --max-time 25 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER