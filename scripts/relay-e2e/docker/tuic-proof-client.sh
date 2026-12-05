#!/usr/bin/env sh
set -eu
TOKEN="${TUIC_TOKEN:?}"
ENTRY="${TUIC_ENTRY:-172.30.0.10}"
PORT="${TUIC_PORT:-15831}"
TLS_NAME="${TUIC_TLS_NAME:-relay.test}"

cat > /tmp/tuic-client.json <<EOF
{
  "log": {"level": "error"},
  "inbounds": [{"type": "socks", "listen": "127.0.0.1", "listen_port": 11080, "tag": "in"}],
  "outbounds": [{
    "type": "tuic",
    "tag": "tuic",
    "server": "${ENTRY}",
    "server_port": ${PORT},
    "uuid": "${TOKEN}",
    "password": "${TOKEN}",
    "congestion_control": "bbr",
    "tls": {"enabled": true, "server_name": "${TLS_NAME}", "insecure": true}
  }],
  "route": {"final": "tuic"}
}
EOF

pkill -f 'sing-box run -c /tmp/tuic-client.json' 2>/dev/null || true
sing-box run -c /tmp/tuic-client.json >/tmp/tuic-client.log 2>&1 &
sleep 6
curl -fsS --max-time 15 -x socks5h://127.0.0.1:11080 http://172.30.0.20:18881/ | grep -q EXIT_FOREIGN_MARKER