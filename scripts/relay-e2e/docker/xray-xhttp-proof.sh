#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-xhttp.log ---"; tail -80 /tmp/xray-xhttp.log 2>/dev/null || true' EXIT

TOKEN="${XRAY_PROOF_TOKEN:?}"
ENTRY_HTTPS="${XRAY_ENTRY_HTTPS:-https://172.30.0.10:8443}"
ENTRY_TCP="${XRAY_XHTTP_ENTRY_TCP:-172.30.0.10:42801}"

for _ in $(seq 1 45); do
  (echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null

curl -fsSk -A v2rayN/6.42 "${ENTRY_HTTPS}/sub/${TOKEN}" -o /tmp/xray-sub.json

python3 - <<'PY'
import json

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
out = [o for o in client.get("outbounds", []) if o.get("tag") == "xhttp"]
if not out:
    raise SystemExit("missing xhttp outbound")
client = {
    "log": {"loglevel": "warning"},
    "inbounds": [{"tag": "in", "port": 10810, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": out + [{"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "xhttp"}]},
}
open("/tmp/xray-xhttp.json", "w").write(json.dumps(client))
PY

if ! python3 -c "
import json
c=json.load(open('/tmp/xray-xhttp.json'))
o=next(x for x in c['outbounds'] if x.get('tag')=='xhttp')
rs=(o.get('streamSettings') or {}).get('realitySettings') or {}
exit(0 if rs.get('publicKey') else 1)
" 2>/dev/null; then
  python3 /docker/xray-patch-reality-outbound.py /tmp/xray-xhttp.json /usr/local/etc/xray/e2e-config.json xhttp
fi

python3 - <<'PY'
import json

cfg = json.load(open("/tmp/xray-xhttp.json"))
ob = next(o for o in cfg["outbounds"] if o.get("tag") == "xhttp")
for u in ((ob.get("settings") or {}).get("vnext") or [{}])[0].get("users") or []:
    u.pop("flow", None)
open("/tmp/xray-xhttp.json", "w").write(json.dumps(cfg))
PY

pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json -test
: > /tmp/xray-xhttp.log
xray run -c /tmp/xray-xhttp.json >>/tmp/xray-xhttp.log 2>&1 &
sleep 12
ok=false
for _ in 1 2 3 4 5 6; do
  if curl -fsS --max-time 25 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER; then
    ok=true
    break
  fi
  sleep 4
done
if [ "$ok" != true ]; then
  echo "xhttp foreign marker not reached via socks" >&2
  exit 1
fi