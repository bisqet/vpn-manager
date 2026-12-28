import type { RelayPairConfig } from "./types";
import { isTieredIsolatedPair } from "./isolatedRelay";

export const RELAY_XRAY_VERSION = "26.11.9";

export const RELAY_XRAY_BIN = `/usr/local/lib/vpn-manager/xray/${RELAY_XRAY_VERSION}/xray`;

/** SHA-256 of official Xray-linux release zips for v26.11.9 */
export const RELAY_XRAY_SHA256_BY_ARCH: Record<"64" | "arm64-v8a", string> = {
  "64": "b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82",
  "arm64-v8a": "64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be",
};

export function relayXrayBinFor(config: RelayPairConfig): string {
  return isTieredIsolatedPair(config) ? RELAY_XRAY_BIN : "/usr/local/bin/xray";
}

export function relayUsesPinnedXray(config: RelayPairConfig): boolean {
  return isTieredIsolatedPair(config);
}

export type RenderPinnedXrayInstallOpts = {
  /** Test-only override for install destination */
  binPath?: string;
};

export function renderPinnedXrayInstallBlock(opts?: RenderPinnedXrayInstallOpts): string {
  const bin = opts?.binPath ?? RELAY_XRAY_BIN;
  const parent = bin.replace(/\/[^/]+$/, "");
  const sha64 = RELAY_XRAY_SHA256_BY_ARCH["64"];
  const shaArm = RELAY_XRAY_SHA256_BY_ARCH["arm64-v8a"];
  const ver = RELAY_XRAY_VERSION;
  return `
xr_version_ok() {
  local out
  out=$("$1" version 2>/dev/null) || return 1
  case "$out" in
    "Xray ${ver} "*) return 0;;
  esac
  return 1
}
if [ -x '${bin}' ] && xr_version_ok '${bin}'; then
  :
else
  case "$arch" in
    x86_64|amd64) xr_arch="64"; xr_sha="${sha64}" ;;
    aarch64|arm64) xr_arch="arm64-v8a"; xr_sha="${shaArm}" ;;
    *) echo "Unsupported arch for xray: $arch" >&2; exit 1 ;;
  esac
  xr_tmp=$(mktemp -d)
  cleanup_xr_tmp() { rm -rf "$xr_tmp"; }
  trap cleanup_xr_tmp EXIT
  xr_zip="$xr_tmp/Xray-linux-\${xr_arch}.zip"
  curl -fsSL --max-time 180 -o "$xr_zip" "https://github.com/XTLS/Xray-core/releases/download/v${ver}/Xray-linux-\${xr_arch}.zip"
  echo "\${xr_sha}  $xr_zip" | sha256sum -c -
  unzip -oj "$xr_zip" xray -d "$xr_tmp"
  xr_version_ok "$xr_tmp/xray" || { echo "xray version mismatch after unzip" >&2; exit 1; }
  mkdir -p '${parent}'
  chmod 0755 '${parent}'
  install -m 0755 "$xr_tmp/xray" '${bin}.new'
  mv -f '${bin}.new' '${bin}'
  trap - EXIT
  cleanup_xr_tmp
fi
test -x '${bin}'
`;
}