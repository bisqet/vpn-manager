#!/bin/bash
# Synthetic seventh-pass live shape: cosmetic drift, secret modes, large fetched payload (no real secrets).
set -euo pipefail
ROLE="${ROLE:-entry}"

pad_file() {
  local f="$1"
  local tag="$2"
  [ -f "$f" ] || return 0
  if grep -q "$tag" "$f" 2>/dev/null; then return 0; fi
  python3 - <<PY
from pathlib import Path
p = Path("$f")
chunk = "# ${tag} synthetic padding line\\n"
p.write_text(p.read_text() + "\\n# ${tag}\\n" + chunk * 12000)
PY
}

if [ "$ROLE" = entry ]; then
  chmod 600 /etc/vpn-relay/fast.json /etc/vpn-relay/rathole-server.toml 2>/dev/null || true
  if [ -f /usr/local/sbin/vpn-relay-fw.sh ]; then
    if ! head -1 /usr/local/sbin/vpn-relay-fw.sh | grep -q 'seventh-pass cosmetic'; then
      sed -i '1i# seventh-pass cosmetic (e2e)' /usr/local/sbin/vpn-relay-fw.sh
      printf '\n\n# trailing blank lines for diff normalization\n\n' >> /usr/local/sbin/vpn-relay-fw.sh
    fi
  fi
  pad_file /etc/vpn-relay/rathole-server.toml SEVENTH_PASS_PAD
else
  chmod 600 /etc/vpn-relay/fast.v4.json /etc/vpn-relay/fast.v6.json 2>/dev/null || true
  chmod 600 /etc/vpn-relay/rathole-client.v4.toml /etc/vpn-relay/rathole-client.v6.toml 2>/dev/null || true
  pad_file /etc/vpn-relay/rathole-client.v4.toml SEVENTH_PASS_EXIT_PAD
fi