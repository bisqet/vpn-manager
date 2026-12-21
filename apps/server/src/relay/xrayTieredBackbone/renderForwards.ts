import type { RatholeServiceDef } from "../types";

type Json = Record<string, unknown>;

export function entryForwardInbounds(services: RatholeServiceDef[]): Json[] {
  return services.map((svc) => {
    const bindHost = svc.entryBindHost ?? "0.0.0.0";
    const proto = svc.protocol;
    return {
      tag: `fwd-${svc.name}`,
      listen: bindHost,
      port: svc.entryBindPort,
      protocol: "dokodemo-door",
      settings: {
        network: proto,
        address: "127.0.0.1",
        port: svc.exitLocalPort,
        followRedirect: false,
      },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    };
  });
}

export function entryForwardInboundTags(services: RatholeServiceDef[]): string[] {
  return services.map((s) => `fwd-${s.name}`);
}

export function exitForwardDispatcherInbound(): Json {
  return {
    tag: "backbone-dispatch",
    listen: "127.0.0.1",
    port: 10990,
    protocol: "vless",
    settings: {
      clients: [{ id: "00000000-0000-0000-0000-000000000000", email: "dispatch@local" }],
      decryption: "none",
    },
    streamSettings: { network: "tcp", security: "none" },
  };
}