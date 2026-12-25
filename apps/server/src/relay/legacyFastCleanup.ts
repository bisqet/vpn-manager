import { RELAY_ETC_DIR } from "./defaults";

/** Stop and disable legacy `vpn-fast.service` if the unit file still exists on the host. */
export function buildStopAndDisableLegacyVpnFastShell(): string {
  return `if systemctl list-unit-files 'vpn-fast.service' 2>/dev/null | grep -qE '^vpn-fast\\.service'; then
  systemctl stop 'vpn-fast.service' 2>/dev/null || true
  systemctl disable 'vpn-fast.service' 2>/dev/null || true
fi
`;
}

/** Remove rendered sing-box fast-path configs (Hysteria2 Fast / wg-fra stack). */
export function buildRemoveLegacyFastConfigShell(): string {
  const paths = [
    `${RELAY_ETC_DIR}/fast.json`,
    `${RELAY_ETC_DIR}/fast.v4.json`,
    `${RELAY_ETC_DIR}/fast.v6.json`,
  ]
    .map((p) => `'${p.replace(/'/g, "'\\''")}'`)
    .join(" ");
  return `rm -f ${paths}
`;
}

/** @deprecated Use {@link buildStopAndDisableLegacyVpnFastShell} */
export function buildStopLegacyExitVpnFastBeforeXrayShell(): string {
  return buildStopAndDisableLegacyVpnFastShell();
}