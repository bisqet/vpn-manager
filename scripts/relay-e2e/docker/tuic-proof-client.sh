#!/usr/bin/env bash
set -euo pipefail
trap 'echo "--- /tmp/tuic-client.log ---"; tail -50 /tmp/tuic-client.log 2>/dev/null || true; echo "--- /tmp/tuic-server.log ---"; tail -30 /tmp/tuic-server.log 2>/dev/null || true' EXIT

TOKEN="${TUIC_TOKEN:?}"
ENTRY="${TUIC_ENTRY:-172.30.0.10}"
PORT="${TUIC_PORT:-15831}"
SERVER_CFG="${TUIC_SERVER_CONFIG:-/opt/vpn-manager/test-tuic/config.json}"

readarray -t creds < <(python3 - <<PY
import json, sys
cfg = json.load(open("${SERVER_CFG}"))
inb = cfg.get("inbounds") or []
tuic = next((i for i in inb if i.get("type") == "tuic"), None)
if not tuic:
    raise SystemExit("no tuic inbound in server config")
users = tuic.get("users") or []
match = next((u for u in users if u.get("name") == "${TOKEN}" or u.get("uuid") == "${TOKEN}"), None)
if not match and users:
    match = users[0]
if not match:
    raise SystemExit("no tuic users in server config (sidecar auth not deployed?)")
tls_name = (tuic.get("tls") or {}).get("server_name") or "relay.test"
print(match["uuid"])
print(match["password"])
print(tls_name)
PY
)
UUID="${creds[0]}"
PASSWORD="${creds[1]}"
TLS_NAME="${creds[2]}"

cat > /tmp/tuic-client.json <<EOF
{
  "log": {"level": "info"},
  "inbounds": [{"type": "socks", "listen": "127.0.0.1", "listen_port": 11080, "tag": "in"}],
  "outbounds": [{
    "type": "tuic",
    "tag": "tuic",
    "server": "${ENTRY}",
    "server_port": ${PORT},
    "uuid": "${UUID}",
    "password": "${PASSWORD}",
    "congestion_control": "bbr",
    "udp_relay_mode": "native",
    "tls": {"enabled": true, "server_name": "${TLS_NAME}", "insecure": true, "alpn": ["h3"]}
  }],
  "route": {"final": "tuic"}
}
EOF

pkill -f 'sing-box run -c /tmp/tuic-client.json' 2>/dev/null || true
: > /tmp/tuic-client.log
sing-box run -c /tmp/tuic-client.json >>/tmp/tuic-client.log 2>&1 &
sleep 8
if ! grep -qiE 'connected|success|started' /tmp/tuic-client.log 2>/dev/null; then
  echo "tuic client log (no obvious connect line):" >&2
  tail -20 /tmp/tuic-client.log >&2 || true
fi
curl -fsS --max-time 20 -x socks5h://127.0.0.1:11080 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER