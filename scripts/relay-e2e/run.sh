#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
command -v bun >/dev/null || { curl -fsSL https://bun.sh/install | bash; export PATH="$HOME/.bun/bin:$PATH"; }

echo "=== relay unit + harness tests ==="
bun test apps/server/src/relay

echo "=== render fixtures ==="
RELAY_E2E_LOCAL_XRAY=1 bun scripts/relay-e2e/render-fixtures.ts

echo "=== import/diff no-op (fixtures vs render) ==="
RELAY_E2E_LOCAL_XRAY=1 bun scripts/relay-e2e/import-noop-check.ts
bun test apps/server/src/relay/relayApplyIsolatedSystemd.test.ts

if [ "${SKIP_DOCKER_E2E:-0}" = "1" ]; then
  echo "SKIP_DOCKER_E2E=1 — skipping containers"
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "ERROR: cannot skip docker e2e in CI"
    exit 1
  fi
  exit 0
fi

echo "=== docker e2e ==="
bash scripts/relay-e2e/run-docker.sh
echo "=== all relay e2e passed ==="