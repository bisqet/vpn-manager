#!/usr/bin/env bash
# Drop backbone tier ports without stopping entry terminators or the client path to entry Hy2.
set -euo pipefail
ACTION="${1:-drop}"
EXIT_IP="${2:-172.30.0.20}"
EXIT_PORTS="${3:-}"
ENTRY_PORTS="${4:-}"

if [ -z "$EXIT_PORTS" ] && [ -z "$ENTRY_PORTS" ]; then
  echo "usage: $0 drop|restore [exit-ip] [exit-backbone-ports] [entry-backbone-ports]" >&2
  exit 2
fi

apply_rule() {
  local op="$1"
  local chain="$2"
  local spec="$3"
  if [ "$op" = add ]; then
    iptables -C "$chain" $spec -j DROP 2>/dev/null || iptables -I "$chain" $spec -j DROP
  else
    iptables -D "$chain" $spec -j DROP 2>/dev/null || true
  fi
}

apply_ports() {
  local op="$1"
  local ports="$2"
  local chain="$3"
  local addr_flag="$4"
  local addr="$5"
  local port
  IFS=',' read -r -a port_list <<<"$ports"
  for port in "${port_list[@]}"; do
    [ -n "$port" ] || continue
    apply_rule "$op" "$chain" "$addr_flag $addr -p tcp --dport $port"
    apply_rule "$op" "$chain" "$addr_flag $addr -p udp --dport $port"
  done
}

case "$ACTION" in
  drop)
    apply_ports add "$EXIT_PORTS" OUTPUT -d "$EXIT_IP"
    apply_ports add "$ENTRY_PORTS" INPUT -s "$EXIT_IP"
    ;;
  restore)
    apply_ports del "$EXIT_PORTS" OUTPUT -d "$EXIT_IP"
    apply_ports del "$ENTRY_PORTS" INPUT -s "$EXIT_IP"
    ;;
  *)
    echo "usage: $0 drop|restore [exit-ip] [exit-backbone-ports] [entry-backbone-ports]" >&2
    exit 2
    ;;
esac
