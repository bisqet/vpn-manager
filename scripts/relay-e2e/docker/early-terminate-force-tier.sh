#!/usr/bin/env bash
# Force backbone active tier (one-shot hot_swap) for relay-docker-e2e. Runs inside entry container.
set -euo pipefail
TIER="${1:?tier id}"
ENTRY_ETC="${2:?entry etc dir}"
STATE_DIR="${3:?state dir}"

WD_UNIT="$(systemctl list-units --type=service --all 'vpn-backbone-watchdog*.service' --no-legend 2>/dev/null | awk '{print $1}' | head -1 || true)"
if [ -n "$WD_UNIT" ]; then
  # shellcheck disable=SC2046
  export $(systemctl show "$WD_UNIT" -p Environment --value 2>/dev/null | xargs)
fi

export ETC_DIR="${ETC_DIR:-$ENTRY_ETC}"
export STATE_DIR="${STATE_DIR:-$3}"
export XRAY_BIN="${XRAY_BIN:-/usr/local/bin/xray}"
export XRAY_API_SERVER="${XRAY_API_SERVER:-127.0.0.1:10085}"

printf '%s\n' "$TIER" > "${ETC_DIR}/backbone.active-tier"
python3 - "$TIER" <<'PY'
import os
import sys

sys.path.insert(0, "/usr/local/lib/vpn-backbone")
import watchdog  # noqa: E402

tier = sys.argv[1]
doc = watchdog.load_ladder()
watchdog.hot_swap_tier(tier, doc, "relay_e2e_force_tier")
print(f"hot_swap_ok:{tier}")
PY