/** Pinned sing-box install block (matches applyPhases / relay traffic collector expectations). */
export function renderPinnedSingBoxInstallBlock(): string {
  return `
need_sb=0
if ! command -v sing-box >/dev/null 2>&1; then
  need_sb=1
else
  sb_ver_out=$(sing-box version 2>/dev/null || true)
  case "$sb_ver_out" in
    *with_v2ray_api*) ;;
    *) need_sb=1 ;;
  esac
fi
if [ "$need_sb" = "1" ]; then
  case "$arch" in
    x86_64|amd64) sb_arch="amd64" ;;
    aarch64|arm64) sb_arch="arm64" ;;
    *) echo "Unsupported arch for sing-box: $arch" >&2; exit 1 ;;
  esac
  tmp="/tmp/vpnmgr-sing-box.tar.gz"
  curl -fsSL --max-time 180 -o "$tmp" "https://github.com/bisqet/vpn-manager/releases/download/sing-box-v1.11.5-v2ray-api/sing-box-1.11.5-linux-\${sb_arch}.tar.gz"
  tar -xzf "$tmp" -C /tmp "sing-box-1.11.5-linux-\${sb_arch}/sing-box"
  install -m 0755 "/tmp/sing-box-1.11.5-linux-\${sb_arch}/sing-box" /usr/local/bin/sing-box.new
  mv -f /usr/local/bin/sing-box.new /usr/local/bin/sing-box
  rm -rf "$tmp" "/tmp/sing-box-1.11.5-linux-\${sb_arch}"
fi
command -v sing-box >/dev/null
/usr/local/bin/sing-box version 2>/dev/null | grep -q with_v2ray_api
`;
}