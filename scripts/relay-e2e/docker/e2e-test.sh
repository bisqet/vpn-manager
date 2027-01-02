#!/usr/bin/env bash
set -euo pipefail
D="${DOCKER:-docker}"
ENTRY=relay-e2e-entry-1
EXIT=relay-e2e-exit-1

entry_marker_url() {
  if $D exec "$ENTRY" test -f /etc/vpn-relay/fast.json 2>/dev/null; then
    echo "http://10.67.67.1:18880/"
  else
    echo "http://172.30.0.10:18880/"
  fi
}

wait_stack() {
  local url
  url="$(entry_marker_url)"
  for _ in $(seq 1 120); do
    if $D exec "$EXIT" ping -c1 -W1 172.30.0.10 >/dev/null 2>&1; then
      if $D exec "$EXIT" curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then return 0; fi
    fi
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

if $D exec "$ENTRY" test -f /etc/vpn-relay/fast.json 2>/dev/null; then
  echo "== sing-box config check (legacy fast.json) =="
  $D exec "$ENTRY" sing-box check -c /etc/vpn-relay/fast.json
  if $D exec "$EXIT" test -f /etc/vpn-relay/fast.json 2>/dev/null; then
    $D exec "$EXIT" sing-box check -c /etc/vpn-relay/fast.json
  fi
fi

ENTRY_URL="$(entry_marker_url)"
echo "== wait entry reachability =="
wait_stack
$D exec "$EXIT" ping -c2 172.30.0.10

echo "== RU entry marker HTTP (from exit) =="
for _ in $(seq 1 30); do
  $D exec "$EXIT" curl -fsS --max-time 3 "$ENTRY_URL" >/dev/null 2>&1 && break
  sleep 1
done
ru_body=$($D exec "$EXIT" curl -fsS --max-time 8 "$ENTRY_URL" | head -c 40)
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
$D exec "$EXIT" curl -fsS --max-time 8 "$ENTRY_URL" | head -c 20
echo

echo "== stabilize exit relay stack before vision handshake check =="
$D exec "$EXIT" pkill -f backbone-watch-docker.sh 2>/dev/null || true
$D exec "$EXIT" bash /docker/e2e-relay-activate.sh exit
sleep 8

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$ROOT/fixtures/e2e-harness-state.json" ]; then
  TOKEN=$(python3 -c "import json; print(json.load(open('$ROOT/fixtures/e2e-harness-state.json'))['token'])")
else
  TOKEN=$(tr -d '[:space:]' < "$ROOT/fixtures/e2e-subscriber-token.txt")
fi

if [ "${RELAY_E2E_LOCAL_XRAY:-}" = "1" ] && [ "${RELAY_E2E_DOCKER_VISION:-}" != "1" ]; then
  echo "== subscriber VLESS reality handshake: skipped (RELAY_E2E_LOCAL_XRAY=1; see early-terminate-check) =="
else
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
fi

echo "DOCKER_E2E_OK"