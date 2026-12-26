import type { RelayRenderContext } from "../relay/relayRenderContext";

export function relayEntryOnChainUnits(ctx?: RelayRenderContext): readonly string[] {
  if (ctx) {
    return [ctx.entry.systemd.entryRelay, ctx.entry.systemd.backbone];
  }
  return ["vpn-relay.service", "vpn-backbone.service"] as const;
}

export function relayExitOnChainUnits(ctx?: RelayRenderContext): readonly string[] {
  if (ctx) {
    return [
      ctx.exit.systemd.sidecarXrayExit,
      ctx.exit.systemd.sidecarTuic,
      ctx.exit.systemd.sidecarVision,
      "xray-cdn.service",
    ];
  }
  return [
    "vpn-backbone-xray-exit.service",
    "test-tuic.service",
    "test-vless-vision.service",
    "xray-cdn.service",
  ] as const;
}