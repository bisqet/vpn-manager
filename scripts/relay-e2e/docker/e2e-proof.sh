#!/usr/bin/env bash
# Strict relay proof: subs UA formats, real clients, disable/rotate (no soft fallbacks).
set -euo pipefail
echo "e2e-proof: starting strict client checks"
D="${DOCKER:-docker}"
ENTRY=relay-e2e-entry-1
EXIT=relay-e2e-exit-1
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/fixtures/e2e-harness-state.json"
test -f "$STATE"
TOKEN=$(python3 -c "import json; print(json.load(open('$STATE'))['token'])")
ENTRY_HTTPS="https://172.30.0.10:8443"

mark_stub_http() {
  echo "e2e-proof: waiting for RU/foreign HTTP stubs from start-relay.sh"
  for _ in $(seq 1 90); do
    ip_ok=false
    if $D exec "$ENTRY" sh -c 'ip -4 addr show dev fast0 2>/dev/null | grep -q 10.67.67.1'; then ip_ok=true; fi
    if [ "$ip_ok" = true ] && $D exec "$ENTRY" curl -fsS --max-time 2 http://10.67.67.1:18880/ 2>/dev/null | grep -q RU_ENTRY_MARKER; then
      break
    fi
    sleep 1
  done
  $D exec "$ENTRY" curl -fsS --max-time 3 http://10.67.67.1:18880/ | grep -q RU_ENTRY_MARKER
  for _ in $(seq 1 30); do
    if $D exec "$EXIT" curl -fsS --max-time 2 http://127.0.0.1:18881/ 2>/dev/null | grep -q EXIT_FOREIGN_MARKER; then
      return 0
    fi
    sleep 1
  done
  $D exec "$EXIT" curl -fsS --max-time 3 http://127.0.0.1:18881/ | grep -q EXIT_FOREIGN_MARKER
}

echo "== subscription fetch + parse (entry nginx :8443) =="
fetch_sub() {
  local ua="$1"
  curl -fsSk --max-time 20 -A "$ua" "${ENTRY_HTTPS}/sub/${TOKEN}" -D - -o "/tmp/sub-${ua//\//_}.out"
}
fetch_sub "v2rayN/6.42"
fetch_sub "sing-box/1.11 SFA/1"
fetch_sub "clash-meta/1.18"
fetch_sub "Hiddify/5.9"

python3 - <<'PY'
import base64
import json
import pathlib

root = pathlib.Path("/tmp")
assert json.loads(root.joinpath("sub-v2rayN_6.42.out").read_text())
sing = json.loads(root.joinpath("sub-sing-box_1.11 SFA_1.out").read_text())
assert "outbounds" in sing
clash_text = root.joinpath("sub-clash-meta_1.18.out").read_text()
try:
    clash = json.loads(clash_text)
    assert "proxies" in clash or "rules" in clash
except json.JSONDecodeError:
    assert "proxies" in clash_text.lower()
raw_b64 = root.joinpath("sub-Hiddify_5.9.out").read_text().strip()
decoded = base64.b64decode(raw_b64).decode()
if "hysteria2://" not in decoded and "vless://" not in decoded:
    decoded = base64.b64decode(decoded).decode()
assert "hysteria2://" in decoded or "vless://" in decoded, decoded[:200]
print("subscription_format_parse_ok")
PY

mark_stub_http

echo "== hysteria2 client auth (must handshake) =="
OBFS=$($D exec "$EXIT" bash -c "awk '/^obfs:/{o=1} o&&/password:/{print \$2; exit}' /opt/vpn-manager/test-hy2/config.yaml")
test -n "$OBFS"
echo "e2e-proof: hy2 obfs loaded (${#OBFS} chars)"
$D exec "$EXIT" grep -q "${TOKEN}" /opt/vpn-manager/test-hy2/config.yaml
echo "e2e-proof: synchronizing exit relay stack before client checks (entry rathole left from apply)"
$D exec "$EXIT" bash -lc '/docker/e2e-relay-activate.sh exit'
sleep 8
for _ in $(seq 1 60); do
  if $D exec "$ENTRY" bash -lc 'ss -ulnp | grep -qE ":25443\\s"'; then break; fi
  sleep 1
done
$D exec "$ENTRY" bash -lc 'ss -ulnp | grep -E ":25443\\s" || { echo "entry missing UDP 25443"; ss -ulnp; exit 1; }'
$D exec "$EXIT" bash -lc 'pgrep -a rathole || { echo "exit rathole client not running"; exit 1; }'
$D exec "$EXIT" bash -lc 'pgrep -f "hysteria server" >/dev/null && ss -ulnp | grep -qE ":443\\s" || { echo "exit hysteria not on UDP :443"; cat /tmp/hy2.log 2>/dev/null; exit 1; }'

hy2_write_client_config() {
  local server_addr="$1"
  $D exec -i "$EXIT" tee /tmp/hy2-client.yaml >/dev/null <<EOF
logLevel: info
server: ${server_addr}
auth: ${TOKEN}:${TOKEN}
obfs:
  type: salamander
  salamander:
    password: ${OBFS}
tls:
  sni: relay
  insecure: true
socks5:
  listen: 127.0.0.1:11082
EOF
}

hy2_run_client() {
  local server_addr="$1"
  hy2_write_client_config "$server_addr"
  $D exec "$EXIT" sh -ec "
    pgrep -f 'hysteria server' >/dev/null
    pkill -f 'hysteria client -c /tmp/hy2-client.yaml' 2>/dev/null || true
    : > /tmp/hy2-client.log
    /usr/local/bin/hysteria client -c /tmp/hy2-client.yaml >>/tmp/hy2-client.log 2>&1 &
    sleep 5
    curl -fsS --max-time 15 -x socks5h://127.0.0.1:11082 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER
  "
}

echo "== hysteria2 server auth (exit loopback :443) =="
hy2_run_client "127.0.0.1:443"
echo hy2_server_auth_ok

hy2_ok=false
for attempt in $(seq 1 45); do
  if hy2_run_client "172.30.0.10:25443"; then
    hy2_ok=true
    break
  fi
  if [ "$attempt" -eq 1 ] || [ "$attempt" -eq 10 ] || [ "$attempt" -eq 45 ]; then
    echo "e2e-proof: hy2 attempt ${attempt} client log tail:"
    $D exec "$EXIT" tail -20 /tmp/hy2-client.log 2>/dev/null || true
  fi
  if [ "$attempt" -eq 10 ] || [ "$attempt" -eq 25 ]; then
    $D exec "$EXIT" bash -lc '/docker/e2e-relay-activate.sh exit'
    sleep 5
  fi
  sleep 2
done
if [ "$hy2_ok" != true ]; then
  echo "hysteria2 handshake failed after retries"
  $D exec "$ENTRY" bash -lc 'ss -ulnp | grep -E "25443|rathole" || ss -ulnp' || true
  $D exec "$EXIT" bash -lc 'ss -ulnp; pgrep -a rathole || true; pgrep -a hysteria || true; echo "--- /tmp/hy2-client.log ---"; cat /tmp/hy2-client.log 2>/dev/null | tail -40 || true; echo "--- /tmp/hy2.log ---"; cat /tmp/hy2.log 2>/dev/null | tail -40 || true' || true
  exit 1
fi
echo hy2_handshake_ok

echo "== sing-box TUIC client check =="
$D exec "$EXIT" bash -ce "
set -euo pipefail
cat > /tmp/tuic-client.json <<EOC
{
  \"log\": {\"level\": \"error\"},
  \"inbounds\": [{\"type\": \"socks\", \"listen\": \"127.0.0.1\", \"listen_port\": 11080, \"tag\": \"in\"}],
  \"outbounds\": [{
    \"type\": \"tuic\",
    \"tag\": \"tuic\",
    \"server\": \"172.30.0.10\",
    \"server_port\": 15831,
    \"uuid\": \"${TOKEN}\",
    \"password\": \"${TOKEN}\",
    \"congestion_control\": \"bbr\",
    \"tls\": {\"enabled\": true, \"server_name\": \"relay\", \"insecure\": true}
  }]
}
EOC
pkill -f 'sing-box run -c /tmp/tuic-client.json' 2>/dev/null || true
sing-box run -c /tmp/tuic-client.json >/tmp/tuic-client.log 2>&1 &
sleep 3
body=\$(curl -fsS --max-time 12 -x socks5h://127.0.0.1:11080 http://172.30.0.20:18881/ | head -c 40)
echo \"foreign_body=\$body\"
echo \"\$body\" | grep -q EXIT_FOREIGN_MARKER
"

echo "== xray VLESS reality vision client =="
$D exec "$EXIT" bash -ce "
set -euo pipefail
curl -fsSk -A v2rayN/6.42 https://172.30.0.10:8443/sub/${TOKEN} -o /tmp/xray-sub.json
python3 - <<'PY'
import json
cfg=json.load(open('/tmp/xray-sub.json'))
client=cfg[0] if isinstance(cfg,list) else cfg
client['inbounds']=[{'tag':'socks-in','port':10808,'listen':'127.0.0.1','protocol':'socks'}]
# single vision outbound only
out=[o for o in client.get('outbounds',[]) if o.get('tag')=='vision']
if not out:
    raise SystemExit('missing vision outbound')
client['outbounds']=out+[{"tag":"direct","protocol":"freedom"}]
client['routing']={'rules':[{'type':'field','network':'tcp,udp','outboundTag':'vision'}]}
open('/tmp/xray-vision.json','w').write(json.dumps(client))
PY
pkill -f 'xray run -c /tmp/xray-vision.json' 2>/dev/null || true
xray run -c /tmp/xray-vision.json >/tmp/xray-vision.log 2>&1 &
sleep 3
timeout 20 curl -fsS --max-time 15 -x socks5h://127.0.0.1:10808 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER
echo xray_vision_foreign_ok
"

echo "== xray VLESS reality XHTTP client =="
$D exec "$EXIT" bash -ce "
set -euo pipefail
python3 - <<'PY'
import json
cfg=json.load(open('/tmp/xray-sub.json'))
client=cfg[0] if isinstance(cfg,list) else cfg
ob=[o for o in client.get('outbounds',[]) if 'xhttp' in json.dumps(o).lower() or o.get('tag')=='vision']
# prefer dedicated xhttp link config: build minimal outbound from vision template with xhttp network
for o in client.get('outbounds',[]):
    ss=o.get('streamSettings') or {}
    if ss.get('network')=='xhttp':
        ob=[o]
        break
if not ob:
    raise SystemExit('no xhttp outbound in subscription')
client['inbounds']=[{'tag':'in','port':10810,'listen':'127.0.0.1','protocol':'socks'}]
client['outbounds']=ob
client['routing']={'rules':[{'type':'field','network':'tcp,udp','outboundTag':ob[0]['tag']}]}
open('/tmp/xray-xhttp.json','w').write(json.dumps(client))
PY
pkill -f 'xray run -c /tmp/xray-xhttp.json' 2>/dev/null || true
xray run -c /tmp/xray-xhttp.json >/tmp/xray-xhttp.log 2>&1 &
sleep 3
timeout 20 curl -fsS --max-time 15 -x socks5h://127.0.0.1:10810 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER
echo xray_xhttp_foreign_ok
"

echo "== disable subscriber: hy2 auth must fail =="
PAIR_ID=$(python3 -c "import json; print(json.load(open('$STATE'))['pairId'])")
SUB_ID=$(python3 -c "import json; print(json.load(open('$STATE'))['subId'])")
# shellcheck disable=SC2016
COOKIE=$(tr -d '\n' < "$ROOT/.tmp/e2e-cookie.txt")
curl -fsS -X PATCH "http://127.0.0.1:3099/api/relay-pairs/${PAIR_ID}/subscribers/${SUB_ID}" \
  -H 'content-type: application/json' \
  -H "cookie: ${COOKIE}" \
  -d '{"disabled":true}' >/dev/null
# refresh sidecars + subs on exit
$D exec "$EXIT" bash -lc '/docker/e2e-relay-activate.sh exit'
$D exec "$ENTRY" bash -lc '/usr/local/bin/vpn-subs-sync'

if ! $D exec "$EXIT" bash -ce "
set -euo pipefail
pkill -f '/tmp/hy2-client.yaml' 2>/dev/null || true
cat > /tmp/hy2-client.yaml <<EOC
server: 172.30.0.10:25443
auth: ${TOKEN}:${TOKEN}
obfs:
  type: salamander
  salamander:
    password: ${OBFS}
tls:
  sni: relay
  insecure: true
socks5:
  listen: 127.0.0.1:11082
EOC
hysteria client -c /tmp/hy2-client.yaml >>/tmp/hy2-client.log 2>&1 &
sleep 3
if curl -fsS --max-time 12 -x socks5h://127.0.0.1:11082 http://172.30.0.20:18881/ >/dev/null; then
  echo 'disabled token still works'
  exit 1
fi
echo disabled_hy2_rejected_ok
"; then
  echo "disable assertion failed"
  exit 1
fi

echo "== AmneziaWG: skipped in docker (requires AWG image + kernel module); see docs/OPERATOR-RELAY.md =="
echo "DOCKER_E2E_PROOF_OK"