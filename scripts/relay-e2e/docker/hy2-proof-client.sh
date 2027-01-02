#!/usr/bin/env sh
# Run hysteria client + curl check inside exit container (relay e2e proof).
set -eu
trap 'echo "--- /tmp/hy2-client.log ---"; tail -40 /tmp/hy2-client.log 2>/dev/null || true' EXIT
SERVER="${HY2_SERVER:?}"
TOKEN="${HY2_TOKEN:-}"
OBFS="${HY2_OBFS:?}"
if [ -n "${HY2_AUTH:-}" ]; then
  AUTH="${HY2_AUTH}"
elif [ -n "$TOKEN" ]; then
  AUTH="${TOKEN}:${TOKEN}"
else
  echo "HY2_AUTH or HY2_TOKEN required" >&2
  exit 2
fi
MARKER_URL="${HY2_MARKER_URL:-http://172.30.0.20:18881/}"
SOCKS_PORT="${HY2_SOCKS_PORT:-11082}"

if [ "${HY2_REQUIRE_LOCAL_SERVER:-1}" != "0" ]; then
  pgrep -f 'hysteria server' >/dev/null
fi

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

pkill -f 'hysteria client -c /tmp/hy2-client.yaml' 2>/dev/null || true
: > /tmp/hy2-client.log
/usr/local/bin/hysteria client -c /tmp/hy2-client.yaml >>/tmp/hy2-client.log 2>&1 &
sleep 3
EXPECT_MARKER="${HY2_EXPECT_MARKER:-EXIT_FOREIGN_MARKER}"
curl -fsS --max-time 20 -x "socks5h://127.0.0.1:${SOCKS_PORT}" "${MARKER_URL}" | grep -q "${EXPECT_MARKER}"
