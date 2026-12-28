/**
 * Client-side RU-direct routing patch (ported from reference routing_patch.py).
 * Applied at subscription bundle build time on deep copies — idempotent.
 */

export const ROUTING_TLDS = ["ru", "su", "xn--p1ai"];

export const ROUTING_DETECT_DOMAINS = [
  "ipv4-internet.yandex.net",
  "ipv6-internet.yandex.net",
  "ifconfig.me",
  "api.ipify.org",
  "checkip.amazonaws.com",
  "ip.mail.ru",
  "calls.okcdn.ru",
  "gosuslugi.ru",
  "api.oneme.ru",
  "trace-flow.ru",
  "vk-analytics.ru",
  "apptracer.ru",
  "mobileproxy.passport.yandex.net",
  "mob-manager-aws.mob.taxi.yandex.net",
  "relay-api.eu.2gis.com",
];

export const ROUTING_SERVICE_DOMAINS = [
  "yandex.net",
  "yandex.com",
  "yastatic.net",
  "yandexcloud.net",
  "vk.com",
  "vk.me",
  "vkuser.net",
  "vkuseraudio.net",
  "vk-cdn.net",
  "userapi.com",
  "mycdn.me",
  "tracker-api.my.com",
  "2gis.com",
  "avito.st",
];

export const ROUTING_DIRECT_DOMAINS = [...ROUTING_TLDS, ...ROUTING_DETECT_DOMAINS, ...ROUTING_SERVICE_DOMAINS];
export const ROUTING_RU_DNS = ["77.88.8.8", "77.88.8.1"];

export const GEOSITE_CATEGORY_RU_SRS =
  "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/category-ru.srs";
export const GEOIP_RU_SRS =
  "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/ru.srs";

type XrayConfig = {
  routing: { domainStrategy?: string; rules: Record<string, unknown>[] };
  dns?: { servers?: unknown[] };
};

type SingboxConfig = {
  dns: { rules?: unknown[] };
  outbounds?: { tag?: string }[];
  route: { rules: Record<string, unknown>[]; rule_set?: unknown[] };
};

type ClashConfig = {
  rules: string[];
  dns: { nameserver?: unknown[]; "nameserver-policy"?: Record<string, unknown> };
};

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function xrayAlreadyPatched(xray: XrayConfig): boolean {
  return xray.routing.rules.some(
    (r) =>
      r.outboundTag === "direct" &&
      Array.isArray(r.ip) &&
      (r.ip as string[]).includes(ROUTING_RU_DNS[0]!),
  );
}

export function patchXrayRuDirect(xray: XrayConfig): XrayConfig {
  if (xrayAlreadyPatched(xray)) {
    return deepClone(xray);
  }
  const x = deepClone(xray);
  const r = x.routing;
  r.domainStrategy = "IPIfNonMatch";
  const rules = r.rules;
  let i = rules.findIndex((v) => "balancerTag" in v);
  if (i < 0) {
    i = rules.findIndex((v) => v.outboundTag === "direct");
    if (i < 0) throw new Error("patchXrayRuDirect: no balancer or direct rule found");
  }
  const inserted = [
    { type: "field", ip: ROUTING_RU_DNS, outboundTag: "direct" },
    {
      type: "field",
      domain: ROUTING_DIRECT_DOMAINS.map((d) => `domain:${d}`),
      outboundTag: "direct",
    },
    { type: "field", ip: ["geoip:ru"], outboundTag: "direct" },
  ];
  rules.splice(i, 0, ...inserted);
  const d = x.dns ?? (x.dns = {});
  const srv = (d.servers ??= ["1.1.1.1", "8.8.8.8"]) as unknown[];
  srv.unshift({
    address: ROUTING_RU_DNS[0],
    domains: ROUTING_DIRECT_DOMAINS.map((t) => `domain:${t}`),
    skipFallback: false,
  });
  return x;
}

export function patchSingboxRuDirect(singbox: SingboxConfig): SingboxConfig {
  const s = deepClone(singbox);
  const tags = new Set((s.outbounds ?? []).map((o) => o.tag).filter((t): t is string => typeof t === "string"));
  const sel =
    tags.size === 0 || tags.has("select")
      ? "select"
      : tags.has("auto")
        ? "auto"
        : "direct";
  s.dns ??= { servers: ["1.1.1.1"], rules: [] };
  s.route ??= { rules: [] };
  s.dns.rules = [
    { rule_set: ["ru-domains", "geosite-category-ru"], action: "route", server: "local" },
  ];
  const rt = s.route;
  rt.rule_set = [
    { type: "inline", tag: "ru-domains", rules: [{ domain_suffix: ROUTING_DIRECT_DOMAINS }] },
    {
      type: "remote",
      tag: "geosite-category-ru",
      format: "binary",
      url: GEOSITE_CATEGORY_RU_SRS,
      download_detour: sel,
      update_interval: "3d",
    },
    {
      type: "remote",
      tag: "geoip-ru",
      format: "binary",
      url: GEOIP_RU_SRS,
      download_detour: sel,
      update_interval: "3d",
    },
  ];
  const alreadyHasRuDirect = rt.rules.some(
    (v) =>
      v.outbound === "direct" &&
      Array.isArray(v.rule_set) &&
      (v.rule_set as unknown[]).includes("ru-domains"),
  );
  if (!alreadyHasRuDirect) {
    const i = rt.rules.findIndex((v) => v.ip_is_private === true);
    const at = i >= 0 ? i + 1 : rt.rules.length;
    rt.rules.splice(at, 0, {
      rule_set: ["ru-domains", "geosite-category-ru", "geoip-ru"],
      action: "route",
      outbound: "direct",
    });
  }
  return s;
}

export function patchClashRuDirect(clash: ClashConfig): ClashConfig {
  const c = deepClone(clash);
  const rules = c.rules;
  const i = rules.findIndex((v) => v.startsWith("MATCH"));
  if (i < 0) throw new Error("patchClashRuDirect: no MATCH rule");
  const inserted = [
    ...ROUTING_DIRECT_DOMAINS.map((d) => `DOMAIN-SUFFIX,${d},DIRECT`),
    "GEOSITE,category-ru,DIRECT",
    "GEOIP,RU,DIRECT",
  ];
  rules.splice(i, 0, ...inserted);
  const ns = ["system", ROUTING_RU_DNS[0]!];
  const pol: Record<string, unknown> = { "geosite:category-ru": ns };
  for (const d of ROUTING_DIRECT_DOMAINS) {
    pol[`+.${d}`] = ns;
  }
  c.dns["nameserver-policy"] = pol;
  return c;
}

/** Idempotent: applying twice yields the same direct-rule count before balancer. */
export function countXrayDirectRulesBeforeBalancer(xray: XrayConfig): number {
  const i = xray.routing.rules.findIndex((v) => "balancerTag" in v);
  if (i < 0) return 0;
  return xray.routing.rules
    .slice(0, i)
    .filter((r) => r.outboundTag === "direct").length;
}