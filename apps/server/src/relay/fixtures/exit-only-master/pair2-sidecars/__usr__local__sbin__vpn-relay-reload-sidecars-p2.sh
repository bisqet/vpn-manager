#!/bin/bash
set -euo pipefail
if systemctl cat 'test-hy2-p2.service' >/dev/null 2>&1; then
  systemctl try-reload-or-restart 'test-hy2-p2.service' || systemctl restart 'test-hy2-p2.service'
fi
if systemctl cat 'test-hy2-b-p2.service' >/dev/null 2>&1; then
  systemctl try-reload-or-restart 'test-hy2-b-p2.service' || systemctl restart 'test-hy2-b-p2.service'
fi
if systemctl cat 'test-tuic-p2.service' >/dev/null 2>&1; then
  systemctl try-reload-or-restart 'test-tuic-p2.service' || systemctl restart 'test-tuic-p2.service'
fi
if systemctl cat 'test-vless-vision-p2.service' >/dev/null 2>&1; then
  systemctl try-reload-or-restart 'test-vless-vision-p2.service' || systemctl restart 'test-vless-vision-p2.service'
fi
if systemctl cat 'test-xray-exit-p2.service' >/dev/null 2>&1; then
  systemctl try-reload-or-restart 'test-xray-exit-p2.service' || systemctl restart 'test-xray-exit-p2.service'
fi
