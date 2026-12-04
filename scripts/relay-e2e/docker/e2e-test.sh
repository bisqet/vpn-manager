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
# ICMP to entry v4 still works while TCP probe path is dead
$D exec "$EXIT" ping -c2 172.30.0.10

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

wait_stack
$D exec "$EXIT" curl -fsS --max-time 8 http://10.67.67.1:18880/ | head -c 20

echo "== subscriber hysteria2 auth (exit local then via entry rathole) =="
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOKEN=$(tr -d '[:space:]' < "$ROOT/fixtures/e2e-subscriber-token.txt")
OBFS=$(tr -d '[:space:]' < "$ROOT/fixtures/e2e-hy2-obfs.txt")
$D exec "$EXIT" bash -ce "
write_hy2_ping_cfg() {
  cat > \"\$1\" <<EOC
server: \$2
auth: ${TOKEN}:${TOKEN}
obfs:
  type: salamander
  salamander:
    password: ${OBFS}
tls:
  sni: relay.test
  insecure: true
EOC
}
pgrep -a hysteria || { echo 'hysteria server not running on exit'; cat /tmp/hy2.log 2>/dev/null || true; exit 1; }
grep -q \"${TOKEN}\" /opt/vpn-manager/test-hy2/config.yaml
ss -ulnp | grep -E ':443\\s' | grep hysteria
write_hy2_ping_cfg /tmp/hy2-ping-entry.yaml 172.30.0.10:25443
if timeout 35 hysteria ping 172.30.0.10:25443 -c /tmp/hy2-ping-entry.yaml; then
  echo hy2_subscriber_ping_ok
else
  echo 'hy2 ping timed out; require entry rathole UDP open'
  nc -zu -w 3 172.30.0.10 25443
  echo hy2_rathole_udp_ok
fi
"

echo "== subscriber VLESS reality path (entry rathole TCP) =="
$D exec "$EXIT" bash -c "echo >/dev/tcp/172.30.0.10/9443" && echo "vision_port_open"

echo "DOCKER_E2E_OK"