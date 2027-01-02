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
if [ -z "${XRAY_BIN:-}" ]; then
  if [ -x /usr/local/lib/vpn-manager/xray/26.11.9/xray ]; then
    export XRAY_BIN=/usr/local/lib/vpn-manager/xray/26.11.9/xray
  else
    export XRAY_BIN=/usr/local/bin/xray
  fi
fi
if [ -f "${ETC_DIR}/backbone.json" ]; then
  api_listen=$(python3 - "${ETC_DIR}/backbone.json" <<'PY'
import json
import sys
with open(sys.argv[1], encoding="utf-8") as f:
    doc = json.load(f)
print(doc.get("api", {}).get("listen", "127.0.0.1:10085"))
PY
  )
  export XRAY_API_SERVER="${XRAY_API_SERVER:-$api_listen}"
else
  export XRAY_API_SERVER="${XRAY_API_SERVER:-127.0.0.1:10085}"
fi

if [ "${RELAY_E2E_DOCKER:-}" = "1" ]; then
  python3 - "$TIER" <<'PY'
import sys

sys.path.insert(0, "/usr/local/lib/vpn-backbone")
import watchdog  # noqa: E402

tier = sys.argv[1]
doc = watchdog.load_ladder()
watchdog.write_active_routing_file(tier, doc)
watchdog.write_active_tier(tier)
st = watchdog.load_state()
st["active_tier"] = tier
watchdog.save_state(st)
print(f"hot_swap_ok:{tier}:docker-file-restart")
PY
  pkill -f "xray run -c ${ETC_DIR}/backbone.json" 2>/dev/null || true
  sleep 1
  if [ -f "${ETC_DIR}/backbone-active-routing.json" ]; then
    "$XRAY_BIN" run -c "${ETC_DIR}/backbone.json" -c "${ETC_DIR}/backbone-active-routing.json" \
      >>/tmp/entry-xray-backbone.log 2>&1 &
  else
    "$XRAY_BIN" run -c "${ETC_DIR}/backbone.json" >>/tmp/entry-xray-backbone.log 2>&1 &
  fi
  echo "docker_restarted_backbone_xray pid=$!"
else
  printf '%s\n' "$TIER" > "${ETC_DIR}/backbone.active-tier"
  python3 - "$TIER" <<'PY'
import sys

sys.path.insert(0, "/usr/local/lib/vpn-backbone")
import watchdog  # noqa: E402

tier = sys.argv[1]
doc = watchdog.load_ladder()
method = watchdog.hot_swap_tier(tier, doc, "relay_e2e_force_tier")
print(f"hot_swap_ok:{tier}:{method}")
PY
fi