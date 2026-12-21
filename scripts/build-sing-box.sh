#!/usr/bin/env bash
# Reproducible build script for sing-box with all standard upstream tags + with_v2ray_api.
# Usage:
#   bash scripts/build-sing-box.sh [version] [--publish]
# Example:
#   bash scripts/build-sing-box.sh 1.11.5 --publish
set -euo pipefail

SB_VERSION="${1:-1.11.5}"
PUBLISH="${2:-}"
GO_TOOLCHAIN="${GO_TOOLCHAIN:-go1.24.1}"
SB_TAGS="with_gvisor,with_quic,with_dhcp,with_wireguard,with_ech,with_utls,with_reality_server,with_acme,with_clash_api,with_v2ray_api"
OUT_DIR="${OUT_DIR:-/tmp/sing-box-release-${SB_VERSION}}"
SRC_DIR="${SRC_DIR:-/tmp/sing-box-src-${SB_VERSION}}"

rm -rf "$SRC_DIR" "$OUT_DIR"
git clone --depth 1 --branch "v${SB_VERSION}" https://github.com/SagerNet/sing-box.git "$SRC_DIR"
SB_COMMIT="$(git -C "$SRC_DIR" rev-parse HEAD)"

mkdir -p "$OUT_DIR/sing-box-${SB_VERSION}-linux-amd64" "$OUT_DIR/sing-box-${SB_VERSION}-linux-arm64"
LDFLAGS="-X 'github.com/sagernet/sing-box/constant.Version=${SB_VERSION}' -s -w -buildid="

(
  cd "$SRC_DIR"
  GOTOOLCHAIN="$GO_TOOLCHAIN" CGO_ENABLED=0 GOOS=linux GOARCH=amd64     go build -trimpath -tags "$SB_TAGS" -ldflags "$LDFLAGS"     -o "$OUT_DIR/sing-box-${SB_VERSION}-linux-amd64/sing-box" ./cmd/sing-box

  GOTOOLCHAIN="$GO_TOOLCHAIN" CGO_ENABLED=0 GOOS=linux GOARCH=arm64     go build -trimpath -tags "$SB_TAGS" -ldflags "$LDFLAGS"     -o "$OUT_DIR/sing-box-${SB_VERSION}-linux-arm64/sing-box" ./cmd/sing-box
)

cd "$OUT_DIR"
./sing-box-${SB_VERSION}-linux-amd64/sing-box version
./sing-box-${SB_VERSION}-linux-amd64/sing-box version | grep -q "with_v2ray_api"

tar -czf "sing-box-${SB_VERSION}-linux-amd64.tar.gz" "sing-box-${SB_VERSION}-linux-amd64/sing-box"
tar -czf "sing-box-${SB_VERSION}-linux-arm64.tar.gz" "sing-box-${SB_VERSION}-linux-arm64/sing-box"
sha256sum "sing-box-${SB_VERSION}-linux-amd64.tar.gz" "sing-box-${SB_VERSION}-linux-arm64.tar.gz" > SHA256SUMS.txt
cat SHA256SUMS.txt

if [ "$PUBLISH" = "--publish" ]; then
  TAG="sing-box-v${SB_VERSION}-v2ray-api"
  NOTES="Custom sing-box v${SB_VERSION} (commit ${SB_COMMIT}, ${GO_TOOLCHAIN}, CGO disabled) built with all standard upstream tags plus with_v2ray_api for exact cumulative per-user traffic accounting in vpn-manager.

Build tags:
${SB_TAGS}"
  if gh release view "$TAG" >/dev/null 2>&1; then
    gh release upload "$TAG" --clobber       "sing-box-${SB_VERSION}-linux-amd64.tar.gz"       "sing-box-${SB_VERSION}-linux-arm64.tar.gz"       SHA256SUMS.txt
  else
    gh release create "$TAG"       --title "sing-box v${SB_VERSION} (+with_v2ray_api)"       --notes "$NOTES"       "sing-box-${SB_VERSION}-linux-amd64.tar.gz"       "sing-box-${SB_VERSION}-linux-arm64.tar.gz"       SHA256SUMS.txt
  fi
fi
