#!/bin/bash
set -euo pipefail

# Pass docker-compose `environment` into systemd units (they do not inherit the container env).
mkdir -p /etc/vpn-manager
env | grep -E '^PANEL_E2E_' > /etc/vpn-manager/e2e-container.env || true

exec /sbin/init