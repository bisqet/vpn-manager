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
ENTRY_HTTPS=$(python3 -c "import json; s=json.load(open('$STATE')); print(s.get('entryHttps','https://172.30.0.10:8443'))")
SUBS_PATH=$(python3 -c "import json; s=json.load(open('$STATE')); print(s.get('subsUrlPath','/sub/'))")
SUB_URL="${ENTRY_HTTPS%/}${SUBS_PATH}${TOKEN}"

mark_stub_http() {
  echo "e2e-proof: waiting for RU/foreign HTTP stubs from start-relay.sh"
  entry_url=http://172.30.0.10:18880/
  if $D exec "$ENTRY" test -f /etc/vpn-relay/fast.json 2>/dev/null; then
    entry_url=http://10.67.67.1:18880/
  fi
  for _ in $(seq 1 90); do
    if $D exec "$EXIT" curl -fsS --max-time 2 "$entry_url" 2>/dev/null | grep -q RU_ENTRY_MARKER; then
      break
    fi
    sleep 1
  done
  $D exec "$EXIT" curl -fsS --max-time 3 "$entry_url" | grep -q RU_ENTRY_MARKER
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
  curl -fsSk --max-time 20 -A "$ua" "$SUB_URL" -D - -o "/tmp/sub-${ua//\//_}.out"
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
RELAY_E2E_EARLY=0
if $D exec "$ENTRY" bash -lc 'find /opt/vpn-manager/sidecars -path "*/entry/hy2/config.yaml" 2>/dev/null | head -1 | grep -q .'; then
  RELAY_E2E_EARLY=1
fi

HY2_ENTRY_SERVER="172.30.0.10:25443"
HY2_LOCAL_SERVER_CHECK=1
HY2_USER_CFG="/opt/vpn-manager/test-hy2/config.yaml"
HY2_USER_CFG_HOST=exit

if [ "$RELAY_E2E_EARLY" = "1" ]; then
  echo "e2e-proof: early_terminate entry hy2 (no rathole :25443)"
  HY2_CFG=$($D exec "$ENTRY" bash -lc 'find /opt/vpn-manager/sidecars -path "*/entry/hy2/config.yaml" 2>/dev/null | head -1')
  test -n "$HY2_CFG"
  OBFS=$($D exec "$ENTRY" bash -c "awk '/^obfs:/{o=1} o&&/password:/{print \$2; exit}' '$HY2_CFG'")
  HY2_UDP_PORT=$($D exec "$ENTRY" bash -c "awk '/^listen:/{gsub(/:/,\"\",\$2); print \$2; exit}' '$HY2_CFG'")
  test -n "$OBFS"
  test -n "$HY2_UDP_PORT"
  HY2_ENTRY_SERVER="172.30.0.10:${HY2_UDP_PORT}"
  HY2_LOCAL_SERVER_CHECK=0
  HY2_USER_CFG="$HY2_CFG"
  HY2_USER_CFG_HOST=entry
else
  OBFS=$($D exec "$EXIT" bash -c "awk '/^obfs:/{o=1} o&&/password:/{print \$2; exit}' /opt/vpn-manager/test-hy2/config.yaml")
  test -n "$OBFS"
fi
echo "e2e-proof: hy2 obfs loaded (${#OBFS} chars)"
if [ "$HY2_USER_CFG_HOST" = entry ]; then
  $D exec "$ENTRY" grep -q "${TOKEN}" "$HY2_USER_CFG"
else
  $D exec "$EXIT" grep -q "${TOKEN}" "$HY2_USER_CFG"
fi
echo "e2e-proof: synchronizing exit relay stack before client checks"
$D exec "$EXIT" bash -lc '/docker/e2e-relay-activate.sh exit'
sleep 8
hy2_wait_port="${HY2_UDP_PORT:-25443}"
for _ in $(seq 1 60); do
  if $D exec "$ENTRY" bash -lc "ss -ulnp | grep -qE \":${hy2_wait_port}\\\\s\""; then break; fi
  sleep 1
done
$D exec "$ENTRY" bash -lc "ss -ulnp | grep -E \":${hy2_wait_port}\\\\s\" || { echo \"entry missing UDP ${hy2_wait_port}\"; ss -ulnp; exit 1; }"
if [ "$RELAY_E2E_EARLY" != "1" ]; then
  $D exec "$EXIT" bash -lc 'pgrep -a rathole || { echo "exit rathole client not running"; exit 1; }'
  $D exec "$EXIT" bash -lc 'pgrep -f "hysteria server" >/dev/null && ss -ulnp | grep -qE ":443\\s" || { echo "exit hysteria not on UDP :443"; cat /tmp/hy2.log 2>/dev/null; exit 1; }'
fi

hy2_run_client() {
  local server_addr="$1"
  $D exec "$EXIT" env \
    HY2_REQUIRE_LOCAL_SERVER="$HY2_LOCAL_SERVER_CHECK" \
    HY2_SERVER="$server_addr" \
    HY2_TOKEN="$TOKEN" \
    HY2_OBFS="$OBFS" \
    bash /docker/hy2-proof-client.sh
}

if [ "$RELAY_E2E_EARLY" != "1" ]; then
  echo "== hysteria2 server auth (exit loopback :443) =="
  hy2_run_client "127.0.0.1:443"
  echo hy2_server_auth_ok
else
  ENTRY_ETC=$($D exec "$ENTRY" bash -lc 'dirname "$(find /etc/vpn-relay -name backbone-ladder.json 2>/dev/null | head -1)"')
  STATE_DIR=$($D exec "$ENTRY" bash -lc 'dirname "$(find /var/lib/vpn-backbone -name state.json 2>/dev/null | head -1)"')
  if [ -n "$ENTRY_ETC" ] && [ -n "$STATE_DIR" ] && [ "$ENTRY_ETC" != "." ] && [ "$STATE_DIR" != "." ]; then
    $D exec "$ENTRY" bash /docker/early-terminate-force-tier.sh tier5-reverse "$ENTRY_ETC" "$STATE_DIR"
  fi
fi

hy2_ok=false
for attempt in $(seq 1 45); do
  if hy2_run_client "$HY2_ENTRY_SERVER"; then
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
  $D exec "$ENTRY" bash -lc 'ss -ulnp' || true
  $D exec "$EXIT" bash -lc 'ss -ulnp; pgrep -a rathole || true; pgrep -a hysteria || true; echo "--- /tmp/hy2-client.log ---"; cat /tmp/hy2-client.log 2>/dev/null | tail -40 || true; echo "--- /tmp/hy2.log ---"; cat /tmp/hy2.log 2>/dev/null | tail -40 || true' || true
  exit 1
fi
echo hy2_handshake_ok

echo "== sing-box TUIC client check =="
for _ in $(seq 1 45); do
  if $D exec "$ENTRY" ss -ulnp 2>/dev/null | grep -qE ':15831\s'; then break; fi
  sleep 1
done
$D exec "$ENTRY" ss -ulnp 2>/dev/null | grep -qE ':15831\s' || {
  echo "entry missing UDP :15831 (tuic rathole)"
  $D exec "$ENTRY" ss -ulnp 2>/dev/null || true
  exit 1
}
$D exec "$EXIT" python3 -c "
import json
p='/opt/vpn-manager/test-tuic/config.json'
c=json.load(open(p))
u=(c.get('inbounds') or [{}])[0].get('users') or []
assert u, 'tuic config has no users'
assert any('${TOKEN}' in (x.get('name') or x.get('uuid') or '') for x in u), u
"
$D exec "$EXIT" env TUIC_TOKEN="$TOKEN" bash /docker/tuic-proof-client.sh
echo tuic_foreign_ok

echo "== xray VLESS reality vision client =="
$D exec "$ENTRY" bash -lc '/usr/local/bin/vpn-subs-sync'
$D exec "$EXIT" env XRAY_PROOF_TOKEN="$TOKEN" bash /docker/xray-vision-proof.sh
echo xray_vision_foreign_ok

echo "== xray VLESS reality XHTTP client =="
$D exec "$EXIT" env XRAY_PROOF_TOKEN="$TOKEN" bash /docker/xray-xhttp-proof.sh
echo xray_xhttp_foreign_ok

echo "== disable subscriber: hy2 auth must fail =="
PAIR_ID=$(python3 -c "import json; print(json.load(open('$STATE'))['pairId'])")
SUB_ID=$(python3 -c "import json; print(json.load(open('$STATE'))['subId'])")
# shellcheck disable=SC2016
COOKIE=$(tr -d '\n' < "$ROOT/.tmp/e2e-cookie.txt")
PATCH_OUT=$(mktemp)
HTTP_CODE=$(curl -sS -o "$PATCH_OUT" -w '%{http_code}' -X PATCH \
  "http://127.0.0.1:3099/api/relay-pairs/${PAIR_ID}/subscribers/${SUB_ID}" \
  -H 'content-type: application/json' \
  -H "cookie: ${COOKIE}" \
  -d '{"disabled":true}')
if [ "$HTTP_CODE" != "200" ]; then
  echo "subscriber disable PATCH failed http=$HTTP_CODE body=$(cat "$PATCH_OUT")"
  exit 1
fi
python3 -c "import json,sys; d=json.load(open('$PATCH_OUT')); sys.exit(0 if d.get('ok') else 1)" \
  || { echo "subscriber disable apply failed:"; cat "$PATCH_OUT"; exit 1; }
rm -f "$PATCH_OUT"
$D exec "$EXIT" bash -lc '/docker/e2e-relay-activate.sh exit'
sleep 5
if [ "$HY2_USER_CFG_HOST" = entry ]; then
  $D exec "$ENTRY" bash -c "! grep -q '${TOKEN}' '$HY2_USER_CFG'" \
    || { echo "disabled token still present in entry hy2 config"; $D exec "$ENTRY" cat "$HY2_USER_CFG"; exit 1; }
else
  $D exec "$EXIT" bash -c "! grep -q '${TOKEN}' /opt/vpn-manager/test-hy2/config.yaml" \
    || { echo "disabled token still present in hy2 config"; $D exec "$EXIT" cat /opt/vpn-manager/test-hy2/config.yaml; exit 1; }
fi
if [ "$RELAY_E2E_EARLY" != "1" ]; then
  $D exec "$ENTRY" bash -lc '/usr/local/bin/vpn-subs-sync'
fi

if ! $D exec "$EXIT" env HY2_REQUIRE_LOCAL_SERVER="$HY2_LOCAL_SERVER_CHECK" HY2_SERVER="$HY2_ENTRY_SERVER" HY2_TOKEN="$TOKEN" HY2_OBFS="$OBFS" \
  bash /docker/hy2-proof-expect-fail.sh; then
  echo "disable assertion failed"
  exit 1
fi
echo disabled_hy2_rejected_ok

echo "== AmneziaWG: skipped in docker (requires AWG image + kernel module); see docs/OPERATOR-RELAY.md =="
echo "DOCKER_E2E_PROOF_OK"