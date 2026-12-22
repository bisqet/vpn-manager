import { ROUTING_DETECT_DOMAINS, ROUTING_SERVICE_DOMAINS, ROUTING_TLDS } from "./routingPatch";
import { RU_HUB_SOCKS_PORT } from "./xrayTieredBackbone/constants";

const SERVER_RU_DOMAINS = [...ROUTING_TLDS, ...ROUTING_DETECT_DOMAINS, ...ROUTING_SERVICE_DOMAINS];

export type XrayTemplate = {
  inbounds: Record<string, unknown>[];
  outbounds: Record<string, unknown>[];
  routing: {
    domainStrategy?: string;
    rules: Record<string, unknown>[];
    balancers?: Record<string, unknown>[];
  };
  observatory?: Record<string, unknown>;
};

export function patchXrayServerRuexit(
  template: XrayTemplate,
  ssRuexitPassword: string,
  extraGeositeTags: string[] = [],
): XrayTemplate {
  const t = structuredClone(template);
  t.inbounds = t.inbounds.filter((i) => i.tag !== "ru-hub" && i.tag !== "awg-ru");
  t.inbounds.push(
    {
      tag: "ru-hub",
      listen: "127.0.0.1",
      port: RU_HUB_SOCKS_PORT,
      protocol: "socks",
      settings: { auth: "noauth", udp: true, ip: "127.0.0.1" },
      sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true },
    },
    {
      tag: "awg-ru",
      listen: "0.0.0.0",
      port: 10882,
      protocol: "dokodemo-door",
      settings: { network: "tcp", followRedirect: true },
      sniffing: { enabled: true, destOverride: ["http", "tls"], routeOnly: true },
    },
  );

  t.outbounds = t.outbounds.filter((o) => o.tag !== "ru-exit");
  t.outbounds.push({
    tag: "ru-exit",
    protocol: "shadowsocks",
    settings: {
      servers: [
        {
          address: "10.67.67.1",
          port: 10880,
          method: "2022-blake3-aes-128-gcm",
          password: ssRuexitPassword,
        },
      ],
    },
  });

  t.observatory = {
    subjectSelector: ["ru-exit"],
    probeUrl: "https://www.google.com/generate_204",
    probeInterval: "15s",
    enableConcurrency: true,
  };

  const r = t.routing;
  r.domainStrategy = "IPIfNonMatch";
  r.balancers = [
    {
      tag: "ru-bal",
      selector: ["ru-exit"],
      fallbackTag: "direct",
      strategy: { type: "leastPing" },
    },
  ];

  const old = r.rules;
  const api = old.filter((x) => x.outboundTag === "api");
  const keep = old.filter((x) => x.outboundTag === "blocked" || x.outboundTag === "IPv4");
  const R = { type: "field", balancerTag: "ru-bal" };
  const geosite = [
    ...SERVER_RU_DOMAINS.map((d) => `domain:${d}`),
    "geosite:category-ru",
    "geosite:category-gov-ru",
    ...extraGeositeTags,
  ];
  r.rules = [
    ...api,
    { ...R, inboundTag: ["ru-hub", "awg-ru"] },
    ...keep,
    { ...R, domain: geosite },
    { type: "field", domain: ["geosite:openai"], outboundTag: "warp" },
    { ...R, ip: ["geoip:ru", "77.88.8.8", "77.88.8.1"] },
  ];

  for (const o of t.outbounds) {
    if (o.tag === "direct") {
      const stream = (o.streamSettings ??= {}) as Record<string, unknown>;
      const sock = (stream.sockopt ??= {}) as Record<string, unknown>;
      sock.domainStrategy = "UseIPv4v6";
    }
  }

  return t;
}