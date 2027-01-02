#!/usr/bin/env sh
set -eu
SERVER="${HY2_SERVER:?}"
OBFS="${HY2_OBFS:?}"
if [ -n "${HY2_AUTH:-}" ]; then
  AUTH="${HY2_AUTH}"
elif [ -n "${HY2_TOKEN:-}" ]; then
  AUTH="${HY2_TOKEN}:${HY2_TOKEN}"
else
  echo "HY2_AUTH or HY2_TOKEN required" >&2
  exit 2
fi
SOCKS_PORT="${HY2_SOCKS_PORT:-11083}"

cat > /tmp/hy2-client.yaml <<EOF
logLevel: info
server: ${SERVER}
auth: ${AUTH}
obfs:
  type: salamander
  salamander:
    password: ${OBFS}
tls:
  sni: relay
  insecure: true
socks5:
  listen: 127.0.0.1:${SOCKS_PORT}
EOF

pkill -f 'hysteria client' 2>/dev/null || true
sleep 1
/usr/local/bin/hysteria client -c /tmp/hy2-client.yaml >>/tmp/hy2-client.log 2>&1 &
sleep 8
MARKER_URL="${HY2_MARKER_URL:-http://172.30.0.20:18881/}"
if curl -fsS --max-time 12 -x "socks5h://127.0.0.1:${SOCKS_PORT}" "${MARKER_URL}" >/dev/null 2>&1; then
  echo 'disabled token still works'
  pkill -f 'hysteria client' 2>/dev/null || true
  exit 1
fi
pkill -f 'hysteria client' 2>/dev/null || true