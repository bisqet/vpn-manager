import { XRAY_BACKBONE_EXIT_SYSTEMD_UNIT } from "../relay/xrayTieredBackbone/constants";

export const RELAY_EXIT_ON_CHAIN_UNITS = [
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
  "test-tuic.service",
  "test-vless-vision.service",
  "xray-cdn.service",
] as const;

export const RELAY_ENTRY_ON_CHAIN_UNITS = ["vpn-relay.service", "vpn-backbone.service"] as const;

export const CHAIN_HOP_ON_CHAIN_UNITS = ["x-ui.service", "xray.service"] as const;