#!/bin/bash
# Synthetic seventh-pass live shape: cosmetic drift, secret modes, large fetched payload (no real secrets).
set -euo pipefail
ROLE="${ROLE:-entry}"

if [ "$ROLE" = entry ]; then
  chmod 600 /etc/vpn-relay/rathole-server.toml 2>/dev/null || true
  chmod 600 /etc/vpn-relay/fast.json 2>/dev/null || true
  if [ -f /usr/local/sbin/vpn-relay-fw.sh ]; then
    if ! head -1 /usr/local/sbin/vpn-relay-fw.sh | grep -q 'seventh-pass cosmetic'; then
      sed -i '1i# seventh-pass cosmetic (e2e)' /usr/local/sbin/vpn-relay-fw.sh
      printf '\n\n# trailing blank lines for diff normalization\n\n' >> /usr/local/sbin/vpn-relay-fw.sh
    fi
  fi
else
  chmod 600 /etc/vpn-relay/rathole-client.v4.toml /etc/vpn-relay/rathole-client.v6.toml 2>/dev/null || true
  chmod 600 /etc/vpn-relay/fast.v4.json /etc/vpn-relay/fast.v6.json 2>/dev/null || true
fi