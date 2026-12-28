import { isTieredIsolatedPair } from "./isolatedRelay";
import { resolveSidecarTls } from "./relayProfileNames";
import { requireTuicTlsPaths } from "./relayRenderGuards";
import type { RelayRenderContext } from "./relayRenderContext";
import { renderIsolatedTlsBlock } from "./relaySidecarInstall";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Tiered isolated pair with self-signed sidecar TLS needs a leaf cert pin for Xray 26 clients. */
export function needsSidecarCertPin(config: RelayPairConfig): boolean {
  return isTieredIsolatedPair(config) && !resolveSidecarTls(config).verified;
}

const SIDECAR_CERT_SHA256_RE = /^SIDECAR_CERT_SHA256=([0-9a-f]{64})\s*$/m;

export function parseSidecarCertPinStdout(stdout: string): string | undefined {
  const m = stdout.match(SIDECAR_CERT_SHA256_RE);
  return m?.[1];
}

/** Bash to ensure isolated sidecar leaf cert exists and print its SHA-256 (DER). */
export function renderSidecarCertPinScript(
  config: RelayPairConfig,
  ctx: RelayRenderContext,
  secrets: RelayPairSecrets,
): string {
  const { certPath } = requireTuicTlsPaths(secrets, config, ctx);
  const isolatedTls = renderIsolatedTlsBlock(config, ctx);
  const certShell = certPath.replace(/'/g, `'\\''`);
  return `#!/bin/bash
set -euo pipefail
# sidecar_cert_pin_probe
if ! command -v openssl >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq openssl
fi
${isolatedTls}
CERT_PATH='${certShell}'
TMP_DER="$(mktemp)"
trap 'rm -f "$TMP_DER"' EXIT
openssl x509 -in "$CERT_PATH" -outform DER -out "$TMP_DER"
HASH="$(sha256sum "$TMP_DER" | awk '{print $1}')"
echo "SIDECAR_CERT_SHA256=$HASH"
`;
}