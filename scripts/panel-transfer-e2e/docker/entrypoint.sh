#!/bin/bash
set -euo pipefail

# Test-only lab: password SSH for root. Do not expose on real networks.
export PATH="/usr/local/sbin:$PATH"
ln -sf /usr/local/sbin/vpn-manager-systemctl-shim.sh /usr/local/sbin/systemctl
git config --global --add safe.directory /opt/vpn-manager 2>/dev/null || true

/usr/sbin/sshd -D &
exec sleep infinity