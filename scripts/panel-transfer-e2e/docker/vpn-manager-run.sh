#!/bin/bash
set -euo pipefail

PIDFILE="/run/vpn-manager.pid"
LOG="/var/log/vpn-manager-e2e.log"

stop() {
  if [ -f "$PIDFILE" ]; then
    pid=$(cat "$PIDFILE")
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
      done
    fi
    rm -f "$PIDFILE"
  fi
  pkill -f "/etc/vpn-manager/start.ts" 2>/dev/null || true
}

start() {
  stop
  if [ ! -f /etc/vpn-manager/env ]; then
    echo "missing /etc/vpn-manager/env" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1091
  . /etc/vpn-manager/env
  set +a
  export PATH="/root/.bun/bin:/usr/local/bin:$PATH"
  cd /opt/vpn-manager
  : >"$LOG"
  nohup bun /etc/vpn-manager/start.ts >>"$LOG" 2>&1 &
  echo $! >"$PIDFILE"
}

case "${1:-restart}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  *) echo "usage: $0 {start|stop|restart}" >&2; exit 1 ;;
esac