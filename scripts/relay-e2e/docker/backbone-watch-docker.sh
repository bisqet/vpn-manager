#!/bin/bash
# E2E backbone watcher (no systemd) — same probe rules as production watch script.
set -euo pipefail
D=/etc/vpn-relay
RU4="${RU4:-172.30.0.10}"
RU6="${RU6:-fd90::10}"
PORT="${PORT:-24680}"
INTERVAL="${INTERVAL:-1}"
FAIL_LIMIT="${FAIL_LIMIT:-2}"
BACK_LIMIT="${BACK_LIMIT:-5}"
STATE="$D/backbone.active"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

probe() {
  local host=$RU4
  [ "$1" = v6 ] && host=$RU6
  [ -z "$host" ] && return 1
  local ok=0
  for _ in 1 2 3; do
    if [ "$1" = v6 ]; then
      timeout 2 bash -c "echo >/dev/tcp/[${host}]/${PORT}" 2>/dev/null && ok=$((ok + 1)) || true
    else
      timeout 2 bash -c "echo >/dev/tcp/${host}/${PORT}" 2>/dev/null && ok=$((ok + 1)) || true
    fi
  done
  [ "$ok" -ge 2 ]
}

activate() {
  bash "$SCRIPT_DIR/activate-stack.sh" "$1"
}

# GitHub Actions docker IPv6 is unreliable for rathole control — stay on v4 during e2e.
if [ -f /docker/e2e-mode ]; then
  activate v4
  while true; do
    if ! probe v4; then
      pkill -x rathole 2>/dev/null || true
      rathole -c "$D/rathole-client.toml" &
      sleep 2
    fi
    sleep "$INTERVAL"
  done
fi

cur=$(cat "$STATE" 2>/dev/null || echo none)
if [ "$cur" != v4 ] && [ "$cur" != v6 ]; then
  if probe v6; then activate v6
  elif probe v4; then activate v4
  else activate v6
  fi
  cur=$(cat "$STATE")
fi

bad=0
good6=0
while true; do
  cur=$(cat "$STATE")
  other=v4
  [ "$cur" = v4 ] && other=v6
  if probe "$cur"; then
    bad=0
  else
    bad=$((bad + 1))
    if [ "$bad" -ge "$FAIL_LIMIT" ]; then
      if probe "$other"; then
        activate "$other"
        bad=0
        good6=0
      fi
    fi
  fi
  if [ "$(cat "$STATE")" = v4 ]; then
    if probe v6; then good6=$((good6 + 1)); else good6=0; fi
    if [ "$good6" -ge "$BACK_LIMIT" ]; then
      activate v6
      good6=0
    fi
  fi
  sleep "$INTERVAL"
done