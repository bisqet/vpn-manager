#!/bin/bash
set -euo pipefail

ROLE="${PANEL_E2E_ROLE:-target}"
PANEL_HOST="${PANEL_E2E_PANEL_HOST:-panel-source.example.test}"
PANEL_PORT="${PANEL_E2E_PANEL_PORT:-2053}"
WEB_SLUG="${PANEL_E2E_WEB_SLUG:-e2epanel}"
SUB_BASE="${PANEL_E2E_SUB_BASE:-https://sub.example.test}"
APP_PORT="${PORT:-3000}"
export PATH="/root/.bun/bin:/usr/local/bin:$PATH"

log() {
  echo "[panel-e2e-bootstrap] $*" >&2
}

# Preflight rejects targets that share this host's machine-id; each container must be distinct.
rm -f /etc/machine-id /var/lib/dbus/machine-id 2>/dev/null || true
systemd-machine-id-setup

git config --global --add safe.directory /opt/vpn-manager 2>/dev/null || true

if [ "$ROLE" = "target" ]; then
  log "role=target — empty /opt/vpn-manager for stage_code"
  rm -rf /opt/vpn-manager
  mkdir -p /opt/vpn-manager
  chmod 755 /opt/vpn-manager
  systemctl disable --now vpn-manager.service 2>/dev/null || true
  systemctl disable --now nginx.service 2>/dev/null || true
  log "target bootstrap done"
  exit 0
fi

if [ "$ROLE" != "source" ]; then
  log "unknown PANEL_E2E_ROLE=$ROLE (no-op)"
  exit 0
fi

log "role=source — production layout + systemd vpn-manager"

install -d -m 755 /etc/vpn-manager /var/lib/vpn-manager /etc/vpn-manager/tls
cp /etc/vpn-manager/env.template /etc/vpn-manager/env
{
  echo "VPN_MANAGER_PANEL_HOST=${PANEL_HOST}"
  echo "VPN_MANAGER_PANEL_PORT=${PANEL_PORT}"
} >> /etc/vpn-manager/env
chmod 600 /etc/vpn-manager/env
chmod 644 /etc/vpn-manager/start.ts

SAFE_HOST=$(echo "$PANEL_HOST" | tr -c 'a-zA-Z0-9._-' '_')
CERT="/etc/vpn-manager/tls/${SAFE_HOST}.crt"
KEY="/etc/vpn-manager/tls/${SAFE_HOST}.key"
SUB_CERT="/etc/vpn-manager/tls/sub.example.test.crt"
SUB_KEY="/etc/vpn-manager/tls/sub.example.test.key"

if [ ! -f "$CERT" ]; then
  openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "$KEY" -out "$CERT" -subj "/CN=${PANEL_HOST}" -addext "subjectAltName=DNS:${PANEL_HOST}" 2>/dev/null \
    || openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
      -keyout "$KEY" -out "$CERT" -subj "/CN=${PANEL_HOST}"
fi
if [ ! -f "$SUB_CERT" ]; then
  openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "$SUB_KEY" -out "$SUB_CERT" -subj "/CN=sub.example.test" -addext "subjectAltName=DNS:sub.example.test" 2>/dev/null \
    || openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
      -keyout "$SUB_KEY" -out "$SUB_CERT" -subj "/CN=sub.example.test"
fi

cd /opt/vpn-manager
export PANEL_E2E_PANEL_HOST="$PANEL_HOST"
export WEB_BASE_PATH="$WEB_SLUG"
bun scripts/panel-transfer-e2e/docker/init-source-db.ts
bun scripts/panel-transfer-e2e/docker/render-source-nginx.ts \
  --panel-host "$PANEL_HOST" \
  --panel-port "$PANEL_PORT" \
  --app-port "$APP_PORT" \
  --web-slug "$WEB_SLUG" \
  --sub-base "$SUB_BASE" \
  --panel-cert "$CERT" \
  --panel-key "$KEY" \
  --sub-cert "$SUB_CERT" \
  --sub-key "$SUB_KEY"

nginx -t
systemctl enable nginx.service vpn-manager.service
# Blocking restart deadlocks: this unit is Before=nginx.service until the oneshot exits.
systemctl start --no-block nginx.service
systemctl start --no-block vpn-manager.service

log "source bootstrap done (vpn-manager + nginx starting)"