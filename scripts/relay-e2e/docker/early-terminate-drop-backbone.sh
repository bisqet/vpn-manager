#!/usr/bin/env bash
# Drop backbone tiers without stopping entry terminators (docker e2e fail-closed).
set -euo pipefail
ACTION="${1:-drop}"
EXIT_IP="${2:-172.30.0.20}"

drop_rules() {
  iptables -C OUTPUT -d "$EXIT_IP" -j DROP 2>/dev/null || iptables -I OUTPUT -d "$EXIT_IP" -j DROP
  iptables -C INPUT -s "$EXIT_IP" -j DROP 2>/dev/null || iptables -I INPUT -s "$EXIT_IP" -j DROP
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -C OUTPUT -d fd90::20 -j DROP 2>/dev/null || ip6tables -I OUTPUT -d fd90::20 -j DROP || true
    ip6tables -C INPUT -s fd90::20 -j DROP 2>/dev/null || ip6tables -I INPUT -s fd90::20 -j DROP || true
  fi
}

restore_rules() {
  iptables -D OUTPUT -d "$EXIT_IP" -j DROP 2>/dev/null || true
  iptables -D INPUT -s "$EXIT_IP" -j DROP 2>/dev/null || true
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -D OUTPUT -d fd90::20 -j DROP 2>/dev/null || true
    ip6tables -D INPUT -s fd90::20 -j DROP 2>/dev/null || true
  fi
}

case "$ACTION" in
  drop) drop_rules ;;
  restore) restore_rules ;;
  *) echo "usage: $0 drop|restore [exit-ip]" >&2; exit 2 ;;
esac
