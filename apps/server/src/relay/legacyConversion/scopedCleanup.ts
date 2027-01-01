function shellQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/** Legacy units for a tiered pair retirement — never includes production CDN, nginx, or cdn-*. */
export const LEGACY_CONVERSION_ENTRY_UNITS = [
  "vpn-backbone.service",
  "vpn-backbone-udp-bridge.service",
  "vpn-backbone-watchdog.service",
  "vpn-subs-http.service",
  "vpn-subs-sync.timer",
  "vpn-subs-sync.service",
] as const;

export const LEGACY_CONVERSION_EXIT_UNITS = [
  "test-hy2.service",
  "test-hy2-b.service",
  "test-tuic.service",
  "test-vless-vision.service",
  "test-selfsteal-caddy.service",
  "test-xray-exit.service",
  "vpn-backbone.service",
  "vpn-backbone-udp-bridge.service",
  "vpn-backbone-udp-exit.service",
  "vpn-backbone-watchdog.service",
  "vpn-backbone-xray-exit.service",
  "vpn-subs-exit-http.service",
] as const;

const FORBIDDEN_CLEANUP_GLOBS = ["xray-cdn", "nginx", "cdn-"];

export function assertScopedCleanupUnitsSafe(units: readonly string[]): void {
  for (const unit of units) {
    const base = unit.replace(/\.service$|\.timer$/, "");
    for (const forbidden of FORBIDDEN_CLEANUP_GLOBS) {
      if (base.includes(forbidden)) {
        throw new Error(`scoped cleanup must not include ${unit}`);
      }
    }
  }
}

export function renderScopedLegacyCleanupShell(side: "entry" | "exit"): string {
  const units = side === "entry" ? LEGACY_CONVERSION_ENTRY_UNITS : LEGACY_CONVERSION_EXIT_UNITS;
  assertScopedCleanupUnitsSafe(units);
  const quoted = [...new Set(units)].map((u) => shellQuote(u)).join(" ");
  return `set -euo pipefail
# Scoped legacy cleanup — stops/disables legacy units only; does not remove files or touch CDN/nginx.
for u in ${quoted}; do
  systemctl stop "$u" 2>/dev/null || true
  systemctl disable "$u" 2>/dev/null || true
  systemctl reset-failed "$u" 2>/dev/null || true
done
`;
}

export function renderReenableLegacyUnitsShell(side: "entry" | "exit"): string {
  const units = side === "entry" ? LEGACY_CONVERSION_ENTRY_UNITS : LEGACY_CONVERSION_EXIT_UNITS;
  const quoted = units.map((u) => shellQuote(u)).join(" ");
  return `set -euo pipefail
for u in ${quoted}; do
  systemctl enable "$u" 2>/dev/null || true
  systemctl start "$u" 2>/dev/null || true
done
`;
}

export function renderStopIsolatedConversionStackShell(bbNs: string, pairNs: string): string {
  const units = [
    `vpn-backbone-${bbNs}.service`,
    `vpn-backbone-udp-bridge-${bbNs}.service`,
    `vpn-backbone-watchdog-${bbNs}.service`,
    `vpn-backbone-xray-exit-${bbNs}.service`,
    `vpn-backbone-udp-exit-${bbNs}.service`,
    `test-hy2-${pairNs}.service`,
    `test-hy2-b-${pairNs}.service`,
    `test-tuic-${pairNs}.service`,
    `test-vless-vision-${pairNs}.service`,
    `test-selfsteal-caddy-${pairNs}.service`,
    `test-xray-exit-${pairNs}.service`,
  ];
  const quoted = units.map((u) => shellQuote(u)).join(" ");
  return `set -euo pipefail
for u in ${quoted}; do
  systemctl stop "$u" 2>/dev/null || true
  systemctl disable "$u" 2>/dev/null || true
done
`;
}