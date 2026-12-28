import { isSidecarSlotAdopted } from "./liveImportMerge";
import { isIsolatedRelayPair } from "./isolatedRelay";
import { backboneLayout } from "./relayBackboneLayout";
import type { RelayRenderContext } from "./relayRenderContext";
import { exitSidecarDir } from "./relaySidecarAuth";
import {
  AMNEZIA_WG_IMAGE,
  AMNEZIA_WG_REPO_DIGEST,
  RELAY_EXIT_SIDECAR_PINS,
  type SidecarBinaryPin,
} from "./sidecarPins";
import type { RelayPairConfig } from "./types";

function checksumMatch(filePath: string, expectedHex: string): string {
  return `[ "$(sha256sum "${filePath}" | awk '{print $1}')" = "${expectedHex}" ]`;
}

export function renderDownloadSidecarBlock(pin: SidecarBinaryPin): string {
  const tmp = `/tmp/vpnmgr-${pin.id}`;
  let extract = `mv "${tmp}" "${pin.installPath}"`;
  if (pin.archive === "tar.gz" && pin.archiveMember) {
    extract = `tar -xzf "${tmp}" -C /tmp ${pin.archiveMember} && mv "/tmp/${pin.archiveMember}" "${pin.installPath}" && rm -f "${tmp}"`;
  }
  return `
if [ -f "${pin.installPath}" ] && ${checksumMatch(pin.installPath, pin.sha256Hex)}; then
  echo "sidecar ${pin.id}: ok"
else
  rm -f "${pin.installPath}"
  curl -fsSL --max-time 300 -o "${tmp}" "${pin.downloadUrl}"
  ${extract}
  chmod +x "${pin.installPath}"
  ${checksumMatch(pin.installPath, pin.sha256Hex)} || { echo "checksum failed for ${pin.id}"; exit 1; }
fi
`;
}

const LEGACY_OPENSSL_TUIC_TAIL = `mkdir -p /opt/vpn-manager/test-hy2 /opt/vpn-manager/test-hy2-b /opt/vpn-manager/test-tuic /opt/vpn-manager/test-vless-vision /opt/vpn-manager/test-selfsteal /opt/vpn-manager/test-xray-exit
if [ ! -f /opt/vpn-manager/test-tuic/tuic.crt ] || [ ! -f /opt/vpn-manager/test-tuic/tuic.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes \\
    -keyout /opt/vpn-manager/test-tuic/tuic.key \\
    -out /opt/vpn-manager/test-tuic/tuic.crt \\
    -days 3650 -subj "/CN=relay-tuic" 2>/dev/null || true
fi
`;

function renderLegacySidecarInstallBody(config?: RelayPairConfig): string {
  const blocks = RELAY_EXIT_SIDECAR_PINS.map(renderDownloadSidecarBlock).join("\n");
  const dockerPull =
    config && isSidecarSlotAdopted(config, "awg")
      ? ""
      : `
if command -v docker >/dev/null 2>&1; then
  docker pull "${AMNEZIA_WG_IMAGE}"
  if [ -n "${AMNEZIA_WG_REPO_DIGEST}" ]; then
  got=$(docker inspect --format='{{index .RepoDigests 0}}' "${AMNEZIA_WG_IMAGE}" 2>/dev/null | cut -d@ -f2)
  [ "$got" = "${AMNEZIA_WG_REPO_DIGEST}" ] || { echo "AWG digest mismatch"; exit 1; }
  fi
fi`;
  return `${blocks}
${dockerPull}
${LEGACY_OPENSSL_TUIC_TAIL}`;
}

export function renderIsolatedTlsBlock(config: RelayPairConfig, ctx: RelayRenderContext): string {
  const sidecar = config.sidecarTls;
  if (sidecar?.certPath?.trim() && sidecar?.keyPath?.trim()) {
    return "";
  }
  const dir = exitSidecarDir(ctx, "tuic");
  const certPath = `${dir}/tuic.crt`;
  const keyPath = `${dir}/tuic.key`;
  const layout = backboneLayout(ctx);
  const udpCert = `${layout.exitEtc}/udp-tls.crt`;
  const udpKey = `${layout.exitEtc}/udp-tls.key`;
  return `mkdir -p "${dir}" "${layout.exitEtc}"
ensure_cert() {
  local cert="$1" key="$2" cn="$3"
  if [ -f "$cert" ] && [ -f "$key" ]; then return 0; fi
  mkdir -p "$(dirname "$cert")"
  if ! openssl req -x509 -newkey rsa:2048 -nodes -keyout "$key" -out "$cert" -days 3650 -subj "/CN=$cn"; then
    echo "openssl failed to create certificate at $cert (isolated pair sidecar install)" >&2
    exit 1
  fi
}
ensure_cert "${certPath}" "${keyPath}" "relay-tuic"
ensure_cert "${udpCert}" "${udpKey}" "relay-udp-tls"
`;
}

function renderIsolatedSidecarInstallBody(config: RelayPairConfig, ctx: RelayRenderContext): string {
  const blocks = RELAY_EXIT_SIDECAR_PINS.map(renderDownloadSidecarBlock).join("\n");
  return `${blocks}
${renderIsolatedTlsBlock(config, ctx)}`;
}

export function renderExitSidecarInstallScript(
  config?: RelayPairConfig,
  ctx?: RelayRenderContext,
): string {
  if (config?.adoption?.skipSidecarInstallScript && process.env.VPNMGR_FORCE_SIDECAR_INSTALL !== "1") {
    return `#!/bin/bash
# Adopted relay pair: skip sidecar binary/docker install (set VPNMGR_FORCE_SIDECAR_INSTALL=1 to override)
exit 0
`;
  }
  const isolated = config && ctx && isIsolatedRelayPair(config);
  const body = isolated
    ? renderIsolatedSidecarInstallBody(config, ctx)
    : renderLegacySidecarInstallBody(config);
  return `#!/bin/bash
set -euo pipefail
command -v curl >/dev/null
command -v sha256sum >/dev/null
${body}`;
}