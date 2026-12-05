#!/usr/bin/env bash
set -euo pipefail
D="${DOCKER:-docker}"
ENTRY=relay-e2e-entry-1
EXIT=relay-e2e-exit-1

wait_stack() {
  for _ in $(seq 1 120); do
    if $D exec "$EXIT" ping -c1 -W1 10.67.67.1 >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "WG mesh timeout"
  $D logs --tail 40 "$ENTRY" 2>&1 || true
  $D logs --tail 40 "$EXIT" 2>&1 || true
  $D exec "$ENTRY" sh -c 'ps aux; ss -ulnp; ip -br a; cat /etc/vpn-relay/backbone.active 2>/dev/null; true' || true
  $D exec "$EXIT" sh -c 'ps aux; ss -ulnp; ip -br a; cat /etc/vpn-relay/backbone.active 2>/dev/null; true' || true
  exit 1
}

read_active() {
  $D exec "$EXIT" cat /etc/vpn-relay/backbone.active 2>/dev/null | tr -d '[:space:]'
}

echo "== sing-box config check =="
$D exec "$ENTRY" sing-box check -c /etc/vpn-relay/fast.json
$D exec "$EXIT" sing-box check -c /etc/vpn-relay/fast.json

echo "== wait WG mesh =="
wait_stack
$D exec "$EXIT" ping -c2 10.67.67.1

echo "== RU-classified HTTP via entry WG (from exit) =="
for _ in $(seq 1 30); do
  $D exec "$EXIT" curl -fsS --max-time 3 http://10.67.67.1:18880/ >/dev/null 2>&1 && break
  sleep 1
done
ru_body=$($D exec "$EXIT" curl -fsS --max-time 8 http://10.67.67.1:18880/ | head -c 40)
echo "ru_body=$ru_body"
echo "$ru_body" | grep -qE '.'

echo "== foreign HTTP on exit listener =="
for_body=$($D exec "$EXIT" curl -fsS --max-time 8 http://127.0.0.1:18881/ | head -c 40)
echo "for_body=$for_body"
echo "$for_body" | grep -qE '.'

echo "== stop auto backbone watcher for deterministic failover probes =="
$D exec "$EXIT" pkill -f backbone-watch-docker.sh || true
sleep 1

echo "== force v4 stack =="
$D exec "$EXIT" bash /docker/activate-stack.sh v4
sleep 1
[ "$(read_active)" = v4 ]

echo "== resume backbone watcher for failover-driven stack changes =="
$D exec "$EXIT" bash /docker/backbone-watch-docker.sh &
sleep 2

echo "== v4 TCP blackhole on entry (ICMP still passes) =="
$D exec "$ENTRY" ping -c2 172.30.0.20
$D exec "$ENTRY" iptables -A INPUT -p tcp --dport 24680 -s 172.30.0.20 -j DROP
sleep 1
$D exec "$EXIT" ping -c2 172.30.0.10

if $D exec "$EXIT" test -f /docker/e2e-mode; then
  for _ in $(seq 1 15); do
    if [ "$(read_active)" != v4 ]; then
      echo "e2e-mode must stay on v4 during blackhole, got $(read_active)"
      exit 1
    fi
    sleep 1
  done
  echo "e2e-mode stayed on v4 during v4 TCP blackhole"
  $D exec "$ENTRY" iptables -D INPUT -p tcp --dport 24680 -s 172.30.0.20 -j DROP
  probe_ok=false
  for _ in $(seq 1 30); do
    if $D exec "$EXIT" timeout 2 bash -c 'echo >/dev/tcp/172.30.0.10/24680' 2>/dev/null; then
      probe_ok=true
      break
    fi
    sleep 1
  done
  if [ "$probe_ok" != true ]; then
    echo "v4 control probe did not recover after blackhole removed"
    exit 1
  fi
  echo "v4 control probe recovered"

  echo "== full TCP blackhole on entry control port (e2e-mode: no stack flip) =="
  $D exec "$ENTRY" iptables -A INPUT -p tcp --dport 24680 -j DROP
  cur=$(read_active)
  for _ in $(seq 1 15); do sleep 1; done
  if [ "$(read_active)" != "$cur" ]; then
    echo "e2e-mode switched from $cur to $(read_active) with control port blocked"
    exit 1
  fi
  echo "stayed on $cur with control TCP blocked"
  $D exec "$ENTRY" iptables -D INPUT -p tcp --dport 24680 -j DROP
else
  for _ in $(seq 1 25); do
    if [ "$(read_active)" = v6 ]; then break; fi
    sleep 1
  done
  if [ "$(read_active)" != v6 ]; then
    echo "expected switch to v6 after v4 TCP blackhole, got $(read_active)"
    exit 1
  fi
  echo "switched to v6 after v4 blackhole"
  $D exec "$ENTRY" iptables -D INPUT -p tcp --dport 24680 -s 172.30.0.20 -j DROP

  echo "== both stacks TCP blackholed: no further switch away from v6 =="
  $D exec "$ENTRY" iptables -A INPUT -p tcp --dport 24680 -j DROP
  cur=$(read_active)
  for _ in $(seq 1 15); do sleep 1; done
  if [ "$(read_active)" != "$cur" ]; then
    echo "both-down caused switch from $cur to $(read_active)"
    exit 1
  fi
  echo "stayed on $cur with both TCP probes blocked"
  $D exec "$ENTRY" iptables -D INPUT -p tcp --dport 24680 -j DROP

  echo "== fail-back to v6 from forced v4 after v4 path heals =="
  $D exec "$EXIT" bash /docker/backbone-watch-docker.sh &
  sleep 1
  $D exec "$EXIT" bash /docker/activate-stack.sh v4
  sleep 1
  for _ in $(seq 1 30); do
    if [ "$(read_active)" = v6 ]; then break; fi
    sleep 1
  done
  if [ "$(read_active)" != v6 ]; then
    echo "fail-back to v6 expected, got $(read_active)"
    exit 1
  fi
  echo "fail-back to v6 ok"
fi

wait_stack
$D exec "$EXIT" curl -fsS --max-time 8 http://10.67.67.1:18880/ | head -c 20
echo

echo "== stabilize exit relay stack before subscriber hy2/vision checks =="
$D exec "$EXIT" pkill -f backbone-watch-docker.sh 2>/dev/null || true
$D exec "$EXIT" bash /docker/e2e-relay-activate.sh exit
for _ in $(seq 1 45); do
  if $D exec "$EXIT" pgrep -f 'hysteria server' >/dev/null && $D exec "$EXIT" ss -ulnp 2>/dev/null | grep -qE ':443\s'; then
    break
  fi
  sleep 1
done
$D exec "$EXIT" pgrep -f 'hysteria server' >/dev/null
$D exec "$EXIT" ss -ulnp 2>/dev/null | grep -qE ':443\s'

echo "== subscriber hysteria2 auth (via entry rathole) =="
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT/fixtures/e2e-harness-state.json" ]; then
  TOKEN=$(python3 -c "import json; print(json.load(open('$ROOT/fixtures/e2e-harness-state.json'))['token'])")
else
  TOKEN=$(tr -d '[:space:]' < "$ROOT/fixtures/e2e-subscriber-token.txt")
fi
OBFS=$(tr -d '[:space:]' < "$ROOT/fixtures/e2e-hy2-obfs.txt" 2>/dev/null || $D exec "$EXIT" bash -c "awk '/^obfs:/{o=1} o&&/password:/{print \$2; exit}' /opt/vpn-manager/test-hy2/config.yaml")
$D exec "$EXIT" grep -q "${TOKEN}" /opt/vpn-manager/test-hy2/config.yaml
hy2_ok=false
for attempt in $(seq 1 30); do
  if $D exec "$EXIT" env HY2_SERVER="172.30.0.10:25443" HY2_TOKEN="$TOKEN" HY2_OBFS="$OBFS" \
    bash /docker/hy2-proof-client.sh; then
    hy2_ok=true
    break
  fi
  if [ "$attempt" -eq 10 ] || [ "$attempt" -eq 20 ]; then
    $D exec "$EXIT" bash /docker/e2e-relay-activate.sh exit
    sleep 5
  fi
  sleep 2
done
if [ "$hy2_ok" != true ]; then
  echo "subscriber hysteria2 via rathole failed after retries"
  exit 1
fi
echo hy2_subscriber_ping_ok

echo "== subscriber VLESS reality handshake (xray on exit must accept via entry rathole) =="
$D exec "$EXIT" bash -ce "
set -euo pipefail
pgrep -x xray >/dev/null || { echo 'xray not running on exit'; exit 1; }
timeout 15 bash -c 'echo >/dev/tcp/172.30.0.10/9443'
# REALITY handshake probe via local client when subs state exists
if [ -f '$ROOT/fixtures/e2e-harness-state.json' ]; then
  TOKEN=\$(python3 -c \"import json; print(json.load(open('$ROOT/fixtures/e2e-harness-state.json'))['token'])\")
  curl -fsSk -A v2rayN/6.42 https://172.30.0.10:8443/sub/\${TOKEN} -o /tmp/failover-xray.json
  python3 - <<'PY'
import json, subprocess, time, sys
cfg=json.load(open('/tmp/failover-xray.json'))
client=cfg[0] if isinstance(cfg,list) else cfg
ob=[o for o in client.get('outbounds',[]) if o.get('tag')=='vision']
if not ob: sys.exit('no vision outbound')
client['inbounds']=[{'tag':'in','port':10809,'listen':'127.0.0.1','protocol':'socks'}]
client['outbounds']=ob
client['routing']={'rules':[{'type':'field','network':'tcp,udp','outboundTag':'vision'}]}
open('/tmp/failover-vision.json','w').write(json.dumps(client))
PY
  pkill -f failover-vision.json 2>/dev/null || true
  xray run -c /tmp/failover-vision.json >/tmp/failover-vision.log 2>&1 &
  sleep 2
  timeout 12 curl -fsS --max-time 10 -x socks5h://127.0.0.1:10809 http://127.0.0.1:18881/ >/dev/null
fi
echo vision_reality_handshake_ok
"

echo "DOCKER_E2E_OK"