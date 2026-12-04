#!/usr/bin/env bash
set -euo pipefail
D="${DOCKER:-docker}"

echo "== sing-box config check =="
$D exec relay-e2e-entry-1 sing-box check -c /etc/vpn-relay/fast.json
$D exec relay-e2e-exit-1 sing-box check -c /etc/vpn-relay/fast.json

echo "== wait WG mesh =="
for i in $(seq 1 40); do
  if $D exec relay-e2e-exit-1 ping -c1 -W1 10.67.67.1 >/dev/null 2>&1; then break; fi
  sleep 1
done
$D exec relay-e2e-exit-1 ping -c2 10.67.67.1

echo "== RU-side HTTP on entry WG IP =="
$D exec relay-e2e-exit-1 curl -fsS --max-time 5 http://10.67.67.1:18880/ | head -c 20

echo "== foreign HTTP on exit =="
$D exec relay-e2e-exit-1 curl -fsS --max-time 5 http://127.0.0.1:18881/ | head -c 20

echo "== v4 rathole probe blackhole (ICMP/TCP path) =="
$D exec relay-e2e-entry-1 iptables -A INPUT -p tcp --dport 24680 -s 172.30.0.20 -j DROP
if $D exec relay-e2e-exit-1 bash -c "timeout 1 bash -c 'echo >/dev/tcp/172.30.0.10/24680'"; then
  echo "unexpected v4 probe success"
  exit 1
fi
echo "v4 probe blocked as expected"
$D exec relay-e2e-entry-1 iptables -D INPUT -p tcp --dport 24680 -s 172.30.0.20 -j DROP

echo "DOCKER_E2E_OK"