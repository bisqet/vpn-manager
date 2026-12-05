#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-xhttp.log ---"; tail -80 /tmp/xray-xhttp.log 2>/dev/null || true' EXIT

TOKEN="${XRAY_PROOF_TOKEN:?}"
ENTRY_HTTPS="${XRAY_ENTRY_HTTPS:-https://172.30.0.10:8443}"
ENTRY_TCP="${XRAY_XHTTP_ENTRY_TCP:-172.30.0.10:42801}"
ENTRY="${ENTRY_TCP%:*}"
PORT="${ENTRY_TCP#*:}"

pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true

for _ in $(seq 1 45); do
  (echo >/dev/tcp/${ENTRY}/${PORT}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/${ENTRY}/${PORT}) 2>/dev/null

curl -fsSk -A v2rayN/6.42 "${ENTRY_HTTPS}/sub/${TOKEN}" -o /tmp/xray-sub.json

python3 - <<PY
import copy, json

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
vision = next((o for o in client.get("outbounds", []) if o.get("tag") == "vision"), None)
if not vision:
    raise SystemExit("missing vision outbound")
out = copy.deepcopy(vision)
out["tag"] = "xhttp"
out.pop("streamSettings", None)
vn = (out.get("settings") or {}).get("vnext") or []
if vn:
    vn[0]["address"] = "${ENTRY}"
    vn[0]["port"] = int("${PORT}")
    for u in vn[0].get("users") or []:
        u.pop("flow", None)

client = {
    "log": {"loglevel": "warning"},
    "inbounds": [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": [out, {"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "xhttp"}]},
}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(client))
PY

python3 /docker/xray-patch-reality-outbound.py /tmp/xray-xhttp.json /usr/local/etc/xray/e2e-config.json xhttp

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json -test
: > /tmp/xray-xhttp.log
xray run -c /tmp/xray-xhttp.json >>/tmp/xray-xhttp.log 2>&1 &
sleep 12
curl -fsS --max-time 25 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER