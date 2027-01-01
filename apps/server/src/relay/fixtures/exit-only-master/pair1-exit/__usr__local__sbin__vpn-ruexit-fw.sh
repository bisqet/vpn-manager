#!/bin/bash
set -euo pipefail
iptables -C INPUT -p tcp --dport 10882 ! -i awg-custom0 -j DROP 2>/dev/null || \
  iptables -I INPUT 1 -p tcp --dport 10882 ! -i awg-custom0 -j DROP
ip6tables -C INPUT -p tcp --dport 10882 -j DROP 2>/dev/null || \
  ip6tables -I INPUT 1 -p tcp --dport 10882 -j DROP
nft -f /etc/vpn-relay/ruexit-awg.nft
