#!/usr/bin/env bash
set -e
# vpn-manager: isolated entry firewall (p2)
CHAIN='VPNMGR_P2_IN'
if command -v iptables >/dev/null 2>&1; then
  while iptables -S INPUT 2>/dev/null | grep -qE -- "-j VPNMGR_P2_IN"; do
    rule="$(iptables -S INPUT 2>/dev/null | grep -E -- "-j VPNMGR_P2_IN" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    iptables $rule 2>/dev/null || break
  done
  iptables -F "$CHAIN" 2>/dev/null || true
fi
if command -v ip6tables >/dev/null 2>&1; then
  while ip6tables -S INPUT 2>/dev/null | grep -qE -- "-j VPNMGR_P2_IN"; do
    rule="$(ip6tables -S INPUT 2>/dev/null | grep -E -- "-j VPNMGR_P2_IN" | head -n 1 | sed 's/^-A /-D /')"
    [ -n "$rule" ] || break
    ip6tables $rule 2>/dev/null || break
  done
  ip6tables -F "$CHAIN" 2>/dev/null || true
fi
CHAIN='VPNMGR_P2_IN'
iptables -N "$CHAIN" 2>/dev/null || true
iptables -C "$CHAIN" -p tcp --dport 32612 -s 203.0.113.20 -m comment --comment 'vpn-manager-p2-entry' -j ACCEPT 2>/dev/null || iptables -A "$CHAIN" -p tcp --dport 32612 -s 203.0.113.20 -m comment --comment 'vpn-manager-p2-entry' -j ACCEPT
iptables -C "$CHAIN" -p tcp --dport 32612 -m comment --comment 'vpn-manager-p2-entry' -j DROP 2>/dev/null || iptables -A "$CHAIN" -p tcp --dport 32612 -m comment --comment 'vpn-manager-p2-entry' -j DROP

iptables -C INPUT -p tcp --dport 32612 -j "$CHAIN" 2>/dev/null || \
  iptables -I INPUT 1 -p tcp --dport 32612 -j "$CHAIN"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi '^Status: active'; then
ufw_untagged_allow_present() {
  local port="$1" proto="$2"
  ufw status 2>/dev/null | awk -v port="$port" -v proto="$proto" '
    function trim_comment(line) {
      sub(/[[:space:]]+#.*$/, "", line)
      return line
    }
    BEGIN { found = 0 }
    {
      line = trim_comment($0)
      if (line ~ /\(v6\)/) next
      n = split(line, f, /[[:space:]]+/)
      if (n < 3) next
      spec = f[1]
      if (spec != port "/" proto) next
      act = f[2]
      if (act != "ALLOW" && act != "LIMIT") next
      if (f[3] == "OUT" || f[3] == "FWD") next
      if (f[3] == "IN") fromi = 4
      else fromi = 3
      if (fromi > n || f[fromi] != "Anywhere") next
      found = 1
      exit 0
    }
    END { exit !found }
  '
}
  UFW_TAG='vpn-manager-p2-entry'
  DESIRED="udp/29851 udp/59530 udp/44805 udp/54704 udp/27809 tcp/24693 tcp/17676 tcp/48769 tcp/27036 tcp/38699"
  while :; do
    stale_num="$(ufw status numbered 2>/dev/null | awk -v tag="$UFW_TAG" -v desired=" $DESIRED " '
      /\[/ && $0 ~ ("# " tag "$") {
        n = $0
        sub(/^[^[]*\[ */, "", n)
        sub(/\].*/, "", n)
        if (match($0, /[0-9]+\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          spec = a[2] "/" a[1]
          if (index(desired, " " spec " ") == 0) {
            print n
            exit
          }
        }
      }
    ')"
    [ -n "$stale_num" ] || break
    removed_spec="$(ufw status numbered 2>/dev/null | awk -v num="$stale_num" -v tag="$UFW_TAG" '
      $0 ~ ("^[[ ]*" num "]") && $0 ~ ("# " tag "$") {
        if (match($0, /[0-9]+\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          print a[2] "/" a[1]
          exit
        }
      }
    ')"
    if ufw --force delete "$stale_num" >/dev/null 2>&1; then
      echo "UFW_SYNC:removed ${removed_spec:-unknown} tag=$UFW_TAG"
    else
      break
    fi
  done
  for spec in $DESIRED; do
    [ -n "$spec" ] || continue
    proto="${spec%%/*}"
    port="${spec##*/}"
    if ufw_untagged_allow_present "$port" "$proto"; then
      continue
    fi
    if ufw status numbered 2>/dev/null | grep -qE "[[:space:]]${port}/${proto}[[:space:]].*# $UFW_TAG$"; then
      continue
    fi
    ufw allow "${port}/${proto}" comment "$UFW_TAG" >/dev/null 2>&1 && echo "UFW_SYNC:allow $spec tag=$UFW_TAG" || true
  done
fi
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi '^Status: active'; then
ufw_untagged_allow_present() {
  local port="$1" proto="$2"
  ufw status 2>/dev/null | awk -v port="$port" -v proto="$proto" '
    function trim_comment(line) {
      sub(/[[:space:]]+#.*$/, "", line)
      return line
    }
    BEGIN { found = 0 }
    {
      line = trim_comment($0)
      if (line ~ /\(v6\)/) next
      n = split(line, f, /[[:space:]]+/)
      if (n < 3) next
      spec = f[1]
      if (spec != port "/" proto) next
      act = f[2]
      if (act != "ALLOW" && act != "LIMIT") next
      if (f[3] == "OUT" || f[3] == "FWD") next
      if (f[3] == "IN") fromi = 4
      else fromi = 3
      if (fromi > n || f[fromi] != "Anywhere") next
      found = 1
      exit 0
    }
    END { exit !found }
  '
}
  UFW_TAG='vpn-manager-bb-6-5-entry'
  DESIRED="tcp/32612"
  while :; do
    stale_num="$(ufw status numbered 2>/dev/null | awk -v tag="$UFW_TAG" -v desired=" $DESIRED " '
      /\[/ && $0 ~ ("# " tag "$") {
        n = $0
        sub(/^[^[]*\[ */, "", n)
        sub(/\].*/, "", n)
        if (match($0, /[0-9]+\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          spec = a[2] "/" a[1]
          if (index(desired, " " spec " ") == 0) {
            print n
            exit
          }
        }
      }
    ')"
    [ -n "$stale_num" ] || break
    removed_spec="$(ufw status numbered 2>/dev/null | awk -v num="$stale_num" -v tag="$UFW_TAG" '
      $0 ~ ("^[[ ]*" num "]") && $0 ~ ("# " tag "$") {
        if (match($0, /[0-9]+\/(tcp|udp)/)) {
          spec = substr($0, RSTART, RLENGTH)
          split(spec, a, "/")
          print a[2] "/" a[1]
          exit
        }
      }
    ')"
    if ufw --force delete "$stale_num" >/dev/null 2>&1; then
      echo "UFW_SYNC:removed ${removed_spec:-unknown} tag=$UFW_TAG"
    else
      break
    fi
  done
  for spec in $DESIRED; do
    [ -n "$spec" ] || continue
    proto="${spec%%/*}"
    port="${spec##*/}"
    if ufw_untagged_allow_present "$port" "$proto"; then
      continue
    fi
    if ufw status numbered 2>/dev/null | grep -qE "[[:space:]]${port}/${proto}[[:space:]].*# $UFW_TAG$"; then
      continue
    fi
    ufw allow "${port}/${proto}" comment "$UFW_TAG" >/dev/null 2>&1 && echo "UFW_SYNC:allow $spec tag=$UFW_TAG" || true
  done
fi
