#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-xhttp.log ---"; tail -60 /tmp/xray-xhttp.log 2>/dev/null || true' EXIT

XHTTP_PORT="${XRAY_XHTTP_PORT:-17443}"
XHTTP_SERVER_TAG="${XRAY_XHTTP_SERVER_TAG:-relay-h3}"
test -f /tmp/xray-sub.json

pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true

for _ in $(seq 1 45); do
  (echo >/dev/tcp/127.0.0.1/${XHTTP_PORT}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/127.0.0.1/${XHTTP_PORT}) 2>/dev/null

python3 - <<PY
import json
import copy

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
vision = next((o for o in client.get("outbounds", []) if o.get("tag") == "vision"), None)
if not vision:
    raise SystemExit("missing vision outbound to derive xhttp client")
xhttp_ob = copy.deepcopy(vision)
xhttp_ob["tag"] = "xhttp"
xhttp_ob.pop("streamSettings", None)
vnext = (xhttp_ob.get("settings") or {}).get("vnext") or []
if vnext:
    # Exercise exit xray xHTTP inbound directly (rathole for :42801 is covered by vision TCP proof).
    vnext[0]["address"] = "127.0.0.1"
    vnext[0]["port"] = int("${XHTTP_PORT}")
    for u in vnext[0].get("users") or []:
        u["flow"] = "xtls-rprx-vision"

mini = {
    "log": {"loglevel": "warning"},
    "inbounds": [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": [xhttp_ob, {"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "xhttp"}]},
}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(mini))
PY

python3 /docker/xray-patch-reality-outbound.py /tmp/xray-xhttp.json /usr/local/etc/xray/e2e-config.json "${XHTTP_SERVER_TAG}"

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json -test
: > /tmp/xray-xhttp.log
xray run -c /tmp/xray-xhttp.json >>/tmp/xray-xhttp.log 2>&1 &
sleep 12
curl -fsS --max-time 25 -x socks5h://127.0.0.1:10810 http://127.0.0.1:18881/ | grep -q EXIT_FOREIGN_MARKER