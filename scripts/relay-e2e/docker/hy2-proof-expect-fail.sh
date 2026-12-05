#!/usr/bin/env sh
set -eu
SERVER="${HY2_SERVER:?}"
TOKEN="${HY2_TOKEN:?}"
OBFS="${HY2_OBFS:?}"
SOCKS_PORT="${HY2_SOCKS_PORT:-11082}"

cat > /tmp/hy2-client.yaml <<EOF
logLevel: info
server: ${SERVER}
auth: ${TOKEN}:${TOKEN}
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

pkill -f 'hysteria client -c /tmp/hy2-client.yaml' 2>/dev/null || true
/usr/local/bin/hysteria client -c /tmp/hy2-client.yaml >>/tmp/hy2-client.log 2>&1 &
sleep 6
if curl -fsS --max-time 12 -x "socks5h://127.0.0.1:${SOCKS_PORT}" http://172.30.0.20:18881/ >/dev/null 2>&1; then
  echo 'disabled token still works'
  exit 1
fi