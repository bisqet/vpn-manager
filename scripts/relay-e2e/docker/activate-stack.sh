#!/bin/bash
set -euo pipefail
stack="${1:?v4|v6}"
D=/etc/vpn-relay
cp -f "$D/rathole-client.$stack.toml" "$D/rathole-client.toml"
cp -f "$D/fast.$stack.json" "$D/fast.json"
echo "$stack" > "$D/backbone.active"
pkill -x rathole 2>/dev/null || true
pkill -x sing-box 2>/dev/null || true
sleep 1
rathole -c "$D/rathole-client.toml" &
sing-box run -c "$D/fast.json" &
sleep 2