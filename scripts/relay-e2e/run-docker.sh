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
# TEST-NET-3 loopback alias so adopted panel stub is reachable at a valid public panelHostname.
ADOPTED_PANEL_HOST="${ADOPTED_PANEL_HOST:-203.0.113.20}"
if command -v ip >/dev/null 2>&1; then
  if ! ip addr show dev lo 2>/dev/null | grep -q "${ADOPTED_PANEL_HOST}/"; then
    sudo ip addr add "${ADOPTED_PANEL_HOST}/32" dev lo 2>/dev/null || ip addr add "${ADOPTED_PANEL_HOST}/32" dev lo
  fi
  ping -c1 -W2 "${ADOPTED_PANEL_HOST}" >/dev/null || {
    echo "adopted panel loopback alias ${ADOPTED_PANEL_HOST} not reachable on lo"
    exit 1
  }
fi
export ADOPTED_PANEL_HOST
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
  -p 127.0.0.1:10022:22 \
  --cap-add NET_ADMIN --device /dev/net/tun \
  --sysctl net.ipv4.ip_forward=1 \
  --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  relay-e2e-entry
sleep 12
$D run -d --name relay-e2e-exit-1 \
  --network "$NET" --ip 172.30.0.20 --ip6 fd90::20 \
  --tmpfs /run/vpn-manager:noexec,nosuid,nodev,size=32m \
  -p 127.0.0.1:10023:22 \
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
if [ ! -f apps/server/.env ]; then
  cp apps/server/.env.example apps/server/.env
fi
if ! grep -q '^VPN_MANAGER_PANEL_TLS_INSECURE=' apps/server/.env 2>/dev/null; then
  echo 'VPN_MANAGER_PANEL_TLS_INSECURE=true' >> apps/server/.env
fi
export RELAY_E2E_LOCAL_XRAY=1
export VPN_MANAGER_PANEL_TLS_INSECURE=1
for _ in $(seq 1 60); do
  if nc -z 127.0.0.1 10022 2>/dev/null && nc -z 127.0.0.1 10023 2>/dev/null; then break; fi
  sleep 1
done
sleep 15
bun scripts/relay-e2e/sni443-check.ts
bun scripts/relay-e2e/seventh-pass-docker-check.ts
bun scripts/relay-e2e/api-harness.ts --keep-server &
HARNESS_PID=$!
HARNESS_STATE=scripts/relay-e2e/fixtures/e2e-harness-state.json
for _ in $(seq 1 900); do
  if test -f "$HARNESS_STATE"; then break; fi
  if ! kill -0 "$HARNESS_PID" 2>/dev/null; then
    echo "api-harness exited before writing $HARNESS_STATE"
    wait "$HARNESS_PID" || true
    exit 1
  fi
  sleep 1
done
if ! test -f "$HARNESS_STATE"; then
  echo "timeout waiting for api-harness ($HARNESS_STATE)"
  kill "$HARNESS_PID" 2>/dev/null || true
  exit 1
fi
bun test apps/server/src/relay/relayAdoptedImportRegression.test.ts
bun scripts/relay-e2e/seventh-pass-check.ts
bun scripts/relay-e2e/apply-noop-check.ts
bun scripts/relay-e2e/runtime-stamp-bootstrap-check.ts
bun scripts/relay-e2e/subscriber-lifecycle-check.ts
bun scripts/relay-e2e/host-netheal-docker-check.ts
bun scripts/relay-e2e/sidecar-reload-check.ts
DOCKER="$D" bash scripts/relay-e2e/docker/e2e-test.sh
bun scripts/relay-e2e/multi-chain-teardown-check.ts
DOCKER="$D" bash scripts/relay-e2e/docker/e2e-proof.sh
export RELAY_E2E_DOCKER_VISION=1
bun scripts/relay-e2e/enable-harness-early-terminate.ts
bun scripts/relay-e2e/early-terminate-check.ts
bun scripts/relay-e2e/revert-harness-early-terminate.ts
bun scripts/relay-e2e/adopted-subscriber-lifecycle-check.ts
kill "$HARNESS_PID" 2>/dev/null || true
$D rm -f relay-e2e-entry-1 relay-e2e-exit-1
$D network rm "$NET"