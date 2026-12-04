#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
D="${DOCKER:-docker}"
if ! $D info >/dev/null 2>&1; then
  if sudo $D info >/dev/null 2>&1; then D="sudo $D"; else echo "docker unavailable"; exit 1; fi
fi
export DOCKER="$D"
NET=relay-e2e-net
$D network rm "$NET" 2>/dev/null || true
$D network create \
  --subnet=172.30.0.0/24 \
  --ipv6 \
  --subnet=fd90::/64 \
  "$NET"
$D build -f scripts/relay-e2e/Dockerfile.relay --build-arg ROLE=entry -t relay-e2e-entry .
$D build -f scripts/relay-e2e/Dockerfile.relay --build-arg ROLE=exit -t relay-e2e-exit .
$D rm -f relay-e2e-entry-1 relay-e2e-exit-1 2>/dev/null || true
$D run -d --name relay-e2e-entry-1 \
  --network "$NET" --ip 172.30.0.10 --ip6 fd90::10 \
  --cap-add NET_ADMIN --device /dev/net/tun \
  --sysctl net.ipv4.ip_forward=1 \
  --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  relay-e2e-entry
sleep 12
$D run -d --name relay-e2e-exit-1 \
  --network "$NET" --ip 172.30.0.20 --ip6 fd90::20 \
  --cap-add NET_ADMIN --device /dev/net/tun \
  --sysctl net.ipv4.ip_forward=1 \
  --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  relay-e2e-exit
sleep 30
if ! $D ps --filter name=relay-e2e-entry-1 --format '{{.Status}}' | grep -qi up; then
  echo "entry container not running; logs:"
  $D logs relay-e2e-entry-1 2>&1 | tail -80 || true
fi
if ! $D ps --filter name=relay-e2e-exit-1 --format '{{.Status}}' | grep -qi up; then
  echo "exit container not running; logs:"
  $D logs relay-e2e-exit-1 2>&1 | tail -80 || true
fi
DOCKER="$D" bash scripts/relay-e2e/docker/e2e-test.sh
$D rm -f relay-e2e-entry-1 relay-e2e-exit-1
$D network rm "$NET"