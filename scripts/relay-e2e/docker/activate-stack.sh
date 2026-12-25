#!/bin/bash
set -uo pipefail
stack="${1:?v4|v6}"
D=/etc/vpn-relay
cp -f "$D/rathole-client.$stack.toml" "$D/rathole-client.toml"
if [ -f "$D/fast.$stack.json" ]; then
  cp -f "$D/fast.$stack.json" "$D/fast.json"
fi
echo "$stack" > "$D/backbone.active"
pkill -x rathole 2>/dev/null || true
pkill -x sing-box 2>/dev/null || true
sleep 1
rathole -c "$D/rathole-client.toml" &
if [ -f "$D/fast.json" ]; then
  sing-box run -c "$D/fast.json" &
fi
sleep 2