import { RELAY_ETC_DIR } from "../defaults";
import type { RelayRenderContext } from "../relayRenderContext";
import { backboneLayout } from "../relayBackboneLayout";
import { ladderAfterTier2Provision } from "./ladder";
import { serializeBackboneLadder } from "./ladder";
import { userSuppliedCustomTier2Domain } from "./tier2Domain";
import type { RelayPairConfig } from "../types";
import type { Tier2TlsPlan } from "./tier2Domain";

/** @deprecated Use {@link backboneLayout} via render context. */
export const TIER2_NGINX_CONF = `${RELAY_ETC_DIR}/tier2-nginx.conf`;

export function renderTier2CertProvisionScript(
  plan: Tier2TlsPlan,
  config: RelayPairConfig,
  ctx: RelayRenderContext,
): string {
  const layout = backboneLayout(ctx);
  const ladderSkip = serializeBackboneLadder(ladderAfterTier2Provision(config, false));
  const ladderOk = serializeBackboneLadder(ladderAfterTier2Provision(config, true));
  const mustHaveTier2 = userSuppliedCustomTier2Domain(config) ? "1" : "0";
  return `#!/bin/bash
set -euo pipefail
MUST_CUSTOM=${mustHaveTier2}
STATE=${layout.tier2StatePath}
LADDER=${layout.exitLadderPath}
mkdir -p "${plan.certDir}"
if [ -f "${plan.certPath}" ] && [ -f "${plan.keyPath}" ]; then
  echo '{"ok":true,"source":"existing"}' > "$STATE"
  cat <<'LADDER_OK' > "$LADDER"
${ladderOk}LADDER_OK
  exit 0
fi
if command -v certbot >/dev/null 2>&1; then
  if certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email \\
    -d "${plan.domain}" --cert-path "${plan.certPath}" --key-path "${plan.keyPath}" 2>/dev/null; then
    echo '{"ok":true,"source":"issued"}' > "$STATE"
    cat <<'LADDER_OK' > "$LADDER"
${ladderOk}LADDER_OK
    exit 0
  fi
fi
if [ "$MUST_CUSTOM" = "1" ]; then
  echo "tier2: custom domain/cert required but issuance failed" >&2
  exit 1
fi
echo '{"ok":false,"skipped":true}' > "$STATE"
cat <<'LADDER_SKIP' > "$LADDER"
${ladderSkip}LADDER_SKIP
exit 0
`;
}