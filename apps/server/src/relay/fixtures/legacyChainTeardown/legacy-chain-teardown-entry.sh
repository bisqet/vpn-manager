#!/usr/bin/env bash

set -u

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# vpn-manager chain teardown (entry)

for unit in 'vpn-relay.service' 'vpn-backbone.service' 'vpn-backbone-udp-bridge.service' 'vpn-backbone-udp-exit.service' 'vpn-backbone-watchdog.service' 'vpn-fast.service' 'vpn-relay-fw.service' 'vpn-backbone-watch.service' 'vpn-backbone-watch.timer' 'vpn-subs-http.service' 'vpn-subs-sync.service' 'vpn-subs-sync.timer' 'vpn-sub-sync.service' 'vpn-sub-sync.timer'; do
  unit_file="/etc/systemd/system/$unit"
  if systemctl list-unit-files "$unit" --no-legend 2>/dev/null | grep -q . || [ -e "$unit_file" ]; then
    systemctl stop "$unit" 2>/dev/null || true
    systemctl disable "$unit" 2>/dev/null || true
    if [ -e "$unit_file" ]; then
      rm -f "$unit_file"
    fi
    echo "STOPPED_UNIT:$unit"
  fi
done

shopt -s nullglob
if [ -e '/etc/vpn-relay' ] || [ -L '/etc/vpn-relay' ]; then
  rm -rf '/etc/vpn-relay'
  echo "REMOVED_PATH:/etc/vpn-relay"
fi
if [ -e '/var/lib/vpn-subs' ] || [ -L '/var/lib/vpn-subs' ]; then
  rm -rf '/var/lib/vpn-subs'
  echo "REMOVED_PATH:/var/lib/vpn-subs"
fi
if [ -e '/etc/vpn-subs' ] || [ -L '/etc/vpn-subs' ]; then
  rm -rf '/etc/vpn-subs'
  echo "REMOVED_PATH:/etc/vpn-subs"
fi
if [ -e '/usr/local/lib/vpn-subs' ] || [ -L '/usr/local/lib/vpn-subs' ]; then
  rm -rf '/usr/local/lib/vpn-subs'
  echo "REMOVED_PATH:/usr/local/lib/vpn-subs"
fi
if [ -e '/usr/local/bin/vpn-subs-promote' ] || [ -L '/usr/local/bin/vpn-subs-promote' ]; then
  rm -rf '/usr/local/bin/vpn-subs-promote'
  echo "REMOVED_PATH:/usr/local/bin/vpn-subs-promote"
fi
if [ -e '/usr/local/bin/vpn-subs-sync' ] || [ -L '/usr/local/bin/vpn-subs-sync' ]; then
  rm -rf '/usr/local/bin/vpn-subs-sync'
  echo "REMOVED_PATH:/usr/local/bin/vpn-subs-sync"
fi
if [ -e '/usr/local/sbin/vpn-relay-fw.sh' ] || [ -L '/usr/local/sbin/vpn-relay-fw.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-relay-fw.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-relay-fw.sh"
fi
if [ -e '/usr/local/sbin/vpn-fast-check.sh' ] || [ -L '/usr/local/sbin/vpn-fast-check.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-fast-check.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-fast-check.sh"
fi
if [ -e '/usr/local/sbin/vpn-backbone-watch.sh' ] || [ -L '/usr/local/sbin/vpn-backbone-watch.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-backbone-watch.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-backbone-watch.sh"
fi
if [ -e '/usr/local/sbin/vpn-backbone-watchdog.sh' ] || [ -L '/usr/local/sbin/vpn-backbone-watchdog.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-backbone-watchdog.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-backbone-watchdog.sh"
fi
if [ -e '/usr/local/lib/vpn-backbone/watchdog.py' ] || [ -L '/usr/local/lib/vpn-backbone/watchdog.py' ]; then
  rm -rf '/usr/local/lib/vpn-backbone/watchdog.py'
  echo "REMOVED_PATH:/usr/local/lib/vpn-backbone/watchdog.py"
fi
if [ -e '/var/lib/vpn-backbone' ] || [ -L '/var/lib/vpn-backbone' ]; then
  rm -rf '/var/lib/vpn-backbone'
  echo "REMOVED_PATH:/var/lib/vpn-backbone"
fi
if [ -e '/usr/local/sbin/vpn-sub-sync.sh' ] || [ -L '/usr/local/sbin/vpn-sub-sync.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-sub-sync.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-sub-sync.sh"
fi
shopt -u nullglob



nginx_removed=0
shopt -s nullglob
for target in /etc/nginx/conf.d/vpn-manager-*.conf; do
  if [ -f "$target" ] || [ -L "$target" ]; then
    rm -f "$target"
    echo "REMOVED_PATH:$target"
    nginx_removed=1
  fi
done
if [ -f '/etc/nginx/conf.d/vpn-subs.conf' ] || [ -L '/etc/nginx/conf.d/vpn-subs.conf' ]; then
  rm -f '/etc/nginx/conf.d/vpn-subs.conf'
  echo "REMOVED_PATH:/etc/nginx/conf.d/vpn-subs.conf"
  nginx_removed=1
fi
for target in /etc/nginx/snippets/vpn-manager-*.conf; do
  if [ -f "$target" ] || [ -L "$target" ]; then
    rm -f "$target"
    echo "REMOVED_PATH:$target"
    nginx_removed=1
  fi
done
shopt -u nullglob
if [ "$nginx_removed" -eq 1 ] && systemctl is-active --quiet nginx 2>/dev/null; then
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx 2>/dev/null || echo "WARNING:nginx reload failed"
  else
    echo "WARNING:nginx config test failed after removing vpn-manager snippets; skipped reload"
  fi
fi

if command -v iptables >/dev/null 2>&1; then
  for spec in "24680:tcp" "24681:udp" "8443:tcp" "25443:udp" "16443:udp" "17443:udp" "14723:udp" "15831:udp" "2083:tcp" "9443:tcp" "12043:tcp" "51468:tcp" "42801:tcp" "8445:tcp"; do
    port="${spec%%:*}"
    proto="${spec##*:}"
    if [ "$port" = "22" ] || [ "$port" = "2222" ]; then
      continue
    fi
    while iptables -S INPUT 2>/dev/null | grep -qE -- "-p $proto .*--dport $port "; do
      rule="$(iptables -S INPUT 2>/dev/null | grep -E -- "-p $proto .*--dport $port " | head -n 1 | sed 's/^-A /-D /')"
      [ -n "$rule" ] || break
      iptables $rule 2>/dev/null && echo "CLOSED_FW:iptables INPUT ${port}/${proto}" || break
    done
  done
fi
if command -v ufw >/dev/null 2>&1; then
  ufw_nums="$(ufw status numbered 2>/dev/null | grep -i 'vpn-manager' | grep -viE '(^|[[:space:]])(22|2222)/tcp|OpenSSH' | sed -n 's/^[ *([0-9][0-9]*)].*/\1/p' | sort -rn)"
  for num in $ufw_nums; do
    yes | ufw delete "$num" >/dev/null 2>&1 && echo "CLOSED_FW:ufw rule #$num" || true
  done
fi

systemctl daemon-reload 2>/dev/null || true

systemctl reset-failed 2>/dev/null || true

echo 'TEARDOWN_DONE'