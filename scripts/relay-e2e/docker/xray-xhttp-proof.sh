#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-xhttp.log ---"; tail -60 /tmp/xray-xhttp.log 2>/dev/null || true' EXIT

ENTRY_TCP="${XRAY_XHTTP_ENTRY_TCP:-172.30.0.10:42801}"
test -f /tmp/xray-sub.json

for _ in $(seq 1 45); do
  (echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null

python3 - <<'PY'
import json

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
ob = None
for o in client.get("outbounds", []):
    ss = o.get("streamSettings") or {}
    if ss.get("network") == "xhttp":
        ob = [o]
        break
if not ob:
    raise SystemExit("no xhttp outbound in subscription")
client = {
    "log": {"loglevel": "warning"},
    "inbounds": [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": ob + [{"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": ob[0]["tag"]}]},
}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(client))
PY

if ! python3 -c "
import json
c=json.load(open('/tmp/xray-xhttp.json'))
o=next(x for x in c['outbounds'] if (x.get('streamSettings') or {}).get('network')=='xhttp')
rs=(o.get('streamSettings') or {}).get('realitySettings') or {}
exit(0 if rs.get('publicKey') else 1)
" 2>/dev/null; then
  cp /tmp/xray-xhttp.json /tmp/xray-xhttp-raw.json
  python3 /docker/xray-patch-reality-outbound.py /tmp/xray-xhttp-raw.json /usr/local/etc/xray/e2e-config.json xhttp
  mv /tmp/xray-xhttp-raw.json /tmp/xray-xhttp.json
fi

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json -test
: > /tmp/xray-xhttp.log
xray run -c /tmp/xray-xhttp.json >>/tmp/xray-xhttp.log 2>&1 &
sleep 8
curl -fsS --max-time 20 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER