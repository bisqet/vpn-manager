import { RELAY_ETC_DIR } from "../defaults";

export const XRAY_BACKBONE_CONFIG_PATH = `${RELAY_ETC_DIR}/backbone.json`;
export const XRAY_BACKBONE_UDP_BRIDGE_PATH = `${RELAY_ETC_DIR}/backbone-udp-bridge.json`;
/** Exit-side Xray process for tiered backbone (entry uses {@code vpn-backbone.service}). */
export const XRAY_BACKBONE_EXIT_SYSTEMD_UNIT = "vpn-backbone-xray-exit.service";
/** Adopted / legacy exit Xray config location (rendered applies use {@link XRAY_BACKBONE_CONFIG_PATH}). */
export const XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH = "/etc/vpn-backbone/xray-exit.json";
export const BACKBONE_LADDER_PATH = `${RELAY_ETC_DIR}/backbone-ladder.json`;
export const BACKBONE_ACTIVE_TIER_PATH = `${RELAY_ETC_DIR}/backbone.active-tier`;
export const BACKBONE_TIER2_STATE_PATH = `${RELAY_ETC_DIR}/tier2-provisioned.json`;

/** Dedicated VLESS-Reality port for tier1 (not shared with subscriber xreality). */
export const TIER1_REALITY_PORT = 24789;
/** Exit nginx TLS front (non-443). */
export const TIER2_XHTTP_TLS_PORT = 2083;
/** Xray tier2 XHTTP inbound (behind nginx). */
export const TIER2_XHTTP_INTERNAL_PORT = 12083;
export const BACKBONE_API_PORT = 10085;
export const BACKBONE_ACTIVE_PROBE_PORT = 18081;
export const BACKBONE_TIER_PROBE_BASE_PORT = 18082;
/** Entry SOCKS → sing-box: tier3 (Hy2) only. */
export const UDP_BRIDGE_HY2_SOCKS_PORT = 10885;
/** Entry SOCKS → sing-box: tier4 (TUIC) only. */
export const UDP_BRIDGE_TUIC_SOCKS_PORT = 10886;
/** @deprecated Use {@link UDP_BRIDGE_HY2_SOCKS_PORT} — kept for older references. */
export const UDP_BRIDGE_SOCKS_PORT = UDP_BRIDGE_HY2_SOCKS_PORT;

/** Exit public listeners for backbone Hy2 / TUIC (not subscriber sidecars on 443/15831). */
export const BACKBONE_UDP_HY2_LISTEN_PORT = 24790;
export const BACKBONE_UDP_TUIC_LISTEN_PORT = 24791;

export const XRAY_BACKBONE_UDP_EXIT_CONFIG_PATH = `${RELAY_ETC_DIR}/backbone-udp-exit.json`;
export const XRAY_BACKBONE_ACTIVE_ROUTING_PATH = `${RELAY_ETC_DIR}/backbone-active-routing.json`;
export const XRAY_BACKBONE_UDP_EXIT_SYSTEMD_UNIT = "vpn-backbone-udp-exit.service";
/** Local SOCKS inbound (`ru-hub`) for exit sidecars (Hysteria2 ruexit outbound). */
export const RU_HUB_SOCKS_PORT = 10881;

export const BACKBONE_STATE_DIR = "/var/lib/vpn-backbone";
export const BACKBONE_STATE_PATH = `${BACKBONE_STATE_DIR}/state.json`;
export const BACKBONE_EVENTS_PATH = `${BACKBONE_STATE_DIR}/events.jsonl`;

export const WATCHDOG_ACTIVE_INTERVAL_SEC = 150;
export const WATCHDOG_FAIL_LIMIT = 2;
export const WATCHDOG_RECOVERY_INTERVAL_SEC = 20 * 60;
export const WATCHDOG_CDN_RECOVERY_INTERVAL_SEC = 180;
export const WATCHDOG_PROBE_TIMEOUT_SEC = 6;
export const WATCHDOG_RETRY_DELAY_SEC = 1;

/** Used by scoring helpers only; healthy direct tiers are not preempted by rank. */
export const BACKBONE_STABILITY_SWITCH_MARGIN = 0.12;
export const BACKBONE_STABILITY_SWITCH_COOLDOWN_SEC = 10 * 60;
/** Half-life for weighting recent tier failures in stability score. */
export const BACKBONE_STABILITY_FAIL_HALF_LIFE_SEC = 30 * 60;
/** Probe one standby direct tier every N seconds while active is healthy. */
export const BACKBONE_STANDBY_PROBE_EVERY_SEC = 90;

export const BACKBONE_STABILITY_MODULE_PATH = "/usr/local/lib/vpn-backbone/stability.py";

/** Internal reverse-tunnel domain (not routed on the public internet). */
export const BACKBONE_TIER5_REVERSE_DOMAIN = "vpn-backbone-tier5.internal";

/** Virtual outbound on entry created by the tier5 reverse VLESS client (portal side). */
export const TIER5_REVERSE_PORTAL_OUTBOUND_TAG = "tier5-reverse";

/** Virtual inbound on exit created by tier5 reverse dial outbounds (bridge side). */
export const TIER5_REVERSE_BRIDGE_INBOUND_TAG = "tier5-reverse-tunnel";

/** Independent VLESS reverse dial outbounds on exit (one TCP worker each). */
export const TIER5_REVERSE_WORKER_COUNT = 3;

export function tier5ReverseDialOutboundTag(workerIndex: number): string {
  return `tier5-reverse-dial-${workerIndex}`;
}

export const TIER5_REVERSE_DIAL_OUTBOUND_TAGS = Array.from(
  { length: TIER5_REVERSE_WORKER_COUNT },
  (_, i) => tier5ReverseDialOutboundTag(i + 1),
);

export const WATCHDOG_PROBE_URL = "http://cp.cloudflare.com/generate_204";
export const WATCHDOG_SECONDARY_PROBE_URL = "http://connectivitycheck.gstatic.com/generate_204";
/** HTTPS probe via SOCKS — catches exit :443 hijack into loopback sidecars. */
export const WATCHDOG_HTTPS_PROBE_URL = "https://www.gstatic.com/generate_204";

export const XRAY_API_SERVER = `127.0.0.1:${BACKBONE_API_PORT}`;
export const WATCHDOG_SCRIPT_PATH = "/usr/local/lib/vpn-backbone/watchdog.py";