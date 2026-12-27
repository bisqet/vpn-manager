#!/bin/bash
set -euo pipefail

# systemd is PID 1 — no systemctl shim, no host /etc writes.
exec /sbin/init