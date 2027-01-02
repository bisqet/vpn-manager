#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/xray-vision.log ---"; tail -60 /tmp/xray-vision.log 2>/dev/null || true' EXIT

TOKEN="${XRAY_PROOF_TOKEN:?}"
ENTRY_HTTPS="${XRAY_ENTRY_HTTPS:-https://172.30.0.10:8443}"
ENTRY_TCP="${XRAY_ENTRY_TCP:-172.30.0.10:9443}"

PORT_WAIT_LOOPS="${XRAY_PORT_WAIT_LOOPS:-45}"
for _ in $(seq 1 "$PORT_WAIT_LOOPS"); do
  (echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null && break
  sleep 1
done
(echo >/dev/tcp/${ENTRY_TCP%:*}/${ENTRY_TCP#*:}) 2>/dev/null

if [ -n "${XRAY_SUB_LOCAL:-}" ] && [ -f "$XRAY_SUB_LOCAL" ]; then
  cp "$XRAY_SUB_LOCAL" /tmp/xray-sub.json
elif [ -f "/root/vpn-subs/users/${TOKEN}/xray.json" ]; then
  cp "/root/vpn-subs/users/${TOKEN}/xray.json" /tmp/xray-sub.json
else
  curl -fsSk -A v2rayN/6.42 "${ENTRY_HTTPS}/sub/${TOKEN}" -o /tmp/xray-sub.json
fi
export XRAY_PROOF_TOKEN
python3 - <<'PY'
import json

raw = json.load(open("/tmp/xray-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
out = [o for o in client.get("outbounds", []) if o.get("tag") == "vision"]
if not out:
    raise SystemExit("missing vision outbound")
client = {
    "log": {"loglevel": "info"},
    "inbounds": [{"tag": "socks-in", "port": 10808, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": out + [{"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "vision"}]},
}
open("/tmp/xray-vision.json", "w").write(json.dumps(client))
PY

if ! python3 -c "
import json
c=json.load(open('/tmp/xray-vision.json'))
o=next(x for x in c['outbounds'] if x.get('tag')=='vision')
rs=(o.get('streamSettings') or {}).get('realitySettings') or {}
exit(0 if rs.get('publicKey') else 1)
" 2>/dev/null; then
  cp /tmp/xray-vision.json /tmp/xray-vision-raw.json
  if python3 -c "
import json
srv=json.load(open('/usr/local/etc/xray/e2e-config.json'))
raise SystemExit(0 if any(i.get('tag')=='relay-vision' for i in srv.get('inbounds',[])) else 1)
" 2>/dev/null; then
    python3 /docker/xray-patch-reality-outbound.py /tmp/xray-vision-raw.json /usr/local/etc/xray/e2e-config.json vision
  elif [ -f /opt/vpn-manager/test-vless-vision/config.json ]; then
    python3 /docker/xray-patch-reality-from-singbox.py /tmp/xray-vision-raw.json /opt/vpn-manager/test-vless-vision/config.json vision
  else
    echo "vision proof: no relay-vision inbound and no sing-box sidecar config" >&2
    exit 1
  fi
  mv /tmp/xray-vision-raw.json /tmp/xray-vision.json
fi

pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true
xray run -c /tmp/xray-vision.json -test
: > /tmp/xray-vision.log
xray run -c /tmp/xray-vision.json >>/tmp/xray-vision.log 2>&1 &
sleep 8
loopback_ok=false
if curl -fsS --max-time 15 -x socks5h://127.0.0.1:10808 http://127.0.0.1:18881/ >/tmp/vision-loopback.out 2>/tmp/vision-loopback.err; then
  loopback_ok=true
  echo "vision_loopback_http_ok"
fi
marker_ok=false
if [ "$loopback_ok" = true ] && grep -q EXIT_FOREIGN_MARKER /tmp/vision-loopback.out; then
  marker_ok=true
fi
for marker_url in "${XRAY_MARKER_URLS:-http://172.30.0.20:18881/ http://127.0.0.1:18881/}"; do
  if curl -fsS --max-time 20 -x socks5h://127.0.0.1:10808 "$marker_url" | grep -q EXIT_FOREIGN_MARKER; then
    marker_ok=true
    break
  fi
done
if [ "$marker_ok" != true ]; then
  echo "vision foreign marker not reached via socks (loopback_ok=${loopback_ok})" >&2
  tail -5 /tmp/vision-loopback.err 2>/dev/null || true
  python3 - <<'PY' 2>/dev/null || true
import json
try:
    c = json.load(open("/tmp/xray-vision.json"))
    o = next(x for x in c.get("outbounds", []) if x.get("tag") == "vision")
    rs = (o.get("streamSettings") or {}).get("realitySettings") or {}
    uid = ((o.get("settings") or {}).get("vnext") or [{}])[0].get("users", [{}])[0].get("id")
    print("vision_outbound_publicKey=", (rs.get("publicKey") or "")[:20], "uuid=", uid, sep="")
except Exception as e:
    print("vision_outbound_debug_error", e)
PY
  exit 1
fi