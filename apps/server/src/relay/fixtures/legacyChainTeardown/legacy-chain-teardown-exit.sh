#!/usr/bin/env bash

set -u

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# vpn-manager chain teardown (exit)

for unit in 'vpn-relay.service' 'vpn-backbone-xray-exit.service' 'vpn-fast.service' 'vpn-ruexit-fw.service' 'vpn-backbone-watch.service' 'vpn-backbone-watch.timer' 'test-hy2.service' 'test-hy2-b.service' 'test-tuic.service' 'test-vless-vision.service' 'test-xray-exit.service' 'test-selfsteal.service' 'xray-cdn-test.service'; do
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
for target in /opt/vpn-manager/test-*; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    rm -rf "$target"
    echo "REMOVED_PATH:$target"
  fi
done
if [ -e '/var/lib/vpn-subs' ] || [ -L '/var/lib/vpn-subs' ]; then
  rm -rf '/var/lib/vpn-subs'
  echo "REMOVED_PATH:/var/lib/vpn-subs"
fi
if [ -e '/root/vpn-subs' ] || [ -L '/root/vpn-subs' ]; then
  rm -rf '/root/vpn-subs'
  echo "REMOVED_PATH:/root/vpn-subs"
fi
if [ -e '/usr/local/sbin/vpn-ruexit-fw.sh' ] || [ -L '/usr/local/sbin/vpn-ruexit-fw.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-ruexit-fw.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-ruexit-fw.sh"
fi
if [ -e '/usr/local/sbin/vpn-fast-nat.sh' ] || [ -L '/usr/local/sbin/vpn-fast-nat.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-fast-nat.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-fast-nat.sh"
fi
if [ -e '/usr/local/sbin/vpn-backbone-watch.sh' ] || [ -L '/usr/local/sbin/vpn-backbone-watch.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-backbone-watch.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-backbone-watch.sh"
fi
if [ -e '/usr/local/sbin/vpn-backbone-tier2-cert.sh' ] || [ -L '/usr/local/sbin/vpn-backbone-tier2-cert.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-backbone-tier2-cert.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-backbone-tier2-cert.sh"
fi
if [ -e '/usr/local/sbin/vpn-sub-sync.sh' ] || [ -L '/usr/local/sbin/vpn-sub-sync.sh' ]; then
  rm -rf '/usr/local/sbin/vpn-sub-sync.sh'
  echo "REMOVED_PATH:/usr/local/sbin/vpn-sub-sync.sh"
fi
shopt -u nullglob



nginx_removed=0
shopt -s nullglob
if [ -f '/etc/nginx/conf.d/vpn-manager-cdn-test.conf' ] || [ -L '/etc/nginx/conf.d/vpn-manager-cdn-test.conf' ]; then
  rm -f '/etc/nginx/conf.d/vpn-manager-cdn-test.conf'
  echo "REMOVED_PATH:/etc/nginx/conf.d/vpn-manager-cdn-test.conf"
  nginx_removed=1
fi
shopt -u nullglob
if [ "$nginx_removed" -eq 1 ] && systemctl is-active --quiet nginx 2>/dev/null; then
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx 2>/dev/null || echo "WARNING:nginx reload failed"
  else
    echo "WARNING:nginx config test failed after removing vpn-manager snippets; skipped reload"
  fi
fi

if command -v nft >/dev/null 2>&1; then
  for tbl in "ip ruexit_awg" "inet ruexit_awg" "inet vpn_ruexit"; do
    if nft list table $tbl >/dev/null 2>&1; then
      nft delete table $tbl 2>/dev/null && echo "CLOSED_FW:nft delete table $tbl" || echo "WARNING:failed to delete nft table $tbl"
    fi
  done
fi
if command -v iptables >/dev/null 2>&1; then
  while iptables -D FORWARD -i fast0 -j ACCEPT 2>/dev/null; do
    echo "CLOSED_FW:iptables FORWARD fast0"
  done
  while iptables -D FORWARD -o fast0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null; do
    echo "CLOSED_FW:iptables FORWARD fast0 established"
  done
  while iptables -t nat -S POSTROUTING 2>/dev/null | grep -q -- "-s 10.67.67.0/24 .* -j MASQUERADE"; do
    rule="$(iptables -t nat -S POSTROUTING 2>/dev/null | grep -- "-s 10.67.67.0/24 .* -j MASQUERADE" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables -t nat $rule 2>/dev/null && echo "CLOSED_FW:iptables nat 10.67.67.0/24" || break
  done
  while iptables -S INPUT 2>/dev/null | grep -q -- "--dport 10882 .* -j DROP"; do
    rule="$(iptables -S INPUT 2>/dev/null | grep -- "--dport 10882 .* -j DROP" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables $rule 2>/dev/null && echo "CLOSED_FW:iptables INPUT 10882/tcp" || break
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