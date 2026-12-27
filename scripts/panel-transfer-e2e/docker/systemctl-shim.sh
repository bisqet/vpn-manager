#!/bin/bash
# Minimal systemctl stand-in when full systemd is unavailable in the container.
# Supports vpn-manager.service only — enough for panel transfer e2e.
set -euo pipefail

UNIT="vpn-manager.service"
RUN="/usr/local/sbin/vpn-manager-run.sh"
PIDFILE="/run/vpn-manager.pid"

is_active() {
  if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo active
    return 0
  fi
  echo inactive
  return 3
}

cmd="${1:-}"
shift || true

case "$cmd" in
  daemon-reload)
    exit 0
    ;;
  enable)
    if [ "${1:-}" = "--now" ]; then
      shift
      if [ "${1:-}" = "$UNIT" ]; then
        "$RUN" restart
      fi
    fi
    exit 0
    ;;
  disable)
    "$RUN" stop || true
    exit 0
    ;;
  is-active)
    if [ "${1:-}" = "nginx" ]; then
      if pgrep -x nginx >/dev/null 2>&1; then echo active; exit 0; fi
      echo inactive
      exit 3
    fi
    is_active
    exit $?
    ;;
  reload)
    if [ "${1:-}" = "nginx" ]; then
      if pgrep -x nginx >/dev/null 2>&1; then
        nginx -s reload
      else
        nginx
      fi
      exit 0
    fi
    ;;
  is-enabled)
    echo enabled
    exit 0
    ;;
  start | restart)
    if [ "${1:-}" = "nginx" ]; then
      if pgrep -x nginx >/dev/null 2>&1; then
        [ "$cmd" = "restart" ] && nginx -s stop 2>/dev/null || true
      fi
      nginx
      exit 0
    fi
    if [ "${1:-}" = "$UNIT" ] || [ -z "${1:-}" ]; then
      "$RUN" restart
      exit 0
    fi
    ;;
  stop)
    if [ "${1:-}" = "nginx" ]; then
      nginx -s stop 2>/dev/null || pkill -x nginx 2>/dev/null || true
      exit 0
    fi
    if [ "${1:-}" = "$UNIT" ] || [ -z "${1:-}" ]; then
      "$RUN" stop
      exit 0
    fi
    ;;
  --now)
    # systemctl enable --now vpn-manager.service
    if [ "${1:-}" = "enable" ]; then
      shift
    fi
    if [ "${1:-}" = "$UNIT" ]; then
      "$RUN" restart
      exit 0
    fi
    ;;
esac

if [ "$cmd" = "enable" ] && [ "${1:-}" = "--now" ] && [ "${2:-}" = "$UNIT" ]; then
  "$RUN" restart
  exit 0
fi

if [ "$cmd" = "enable" ] && [ "${1:-}" = "$UNIT" ]; then
  exit 0
fi

echo "vpn-manager-systemctl-shim: unsupported: $cmd $*" >&2
exit 1