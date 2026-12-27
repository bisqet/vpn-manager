import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { maskSecret } from "./secrets";
import { activeCdnFallback } from "./schema";
import { cdnProbeScriptPath } from "./hostPaths";

export function cdnProbeRemotePath(config: RelayPairConfig): string {
  const cf = activeCdnFallback(config);
  if (!cf) return "/usr/local/sbin/vpn-cdn-probe.sh";
  return cdnProbeScriptPath(cf.serviceName, cf);
}

export type CdnInstructionStep = {
  id: string;
  title: string;
  body: string;
  copyValues?: { label: string; value: string; secret?: boolean }[];
};

export type CdnProviderInstructions = {
  provider: string;
  deliveryDomain: string;
  originLockdown: string;
  clientCompatibilityNote: string;
  privacyNote: string;
  steps: CdnInstructionStep[];
};

export function buildCdnProviderInstructions(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  opts?: { revealSecrets?: boolean },
): CdnProviderInstructions | null {
  const cf = activeCdnFallback(config);
  if (!cf) return null;
  const reveal = opts?.revealSecrets === true;
  const domain = cf.deliveryDomain!;
  const token = secrets.cdnEdgeTokenHex ?? "";
  const tokenDisplay = reveal ? token : maskSecret(token);
  const originIp = config.exitAddresses.ipv4;
  const yandexCnameTarget =
    cf.cdnCnameTarget?.trim() || "*.topology.gslb.yccdn.ru (from resource Overview → DNS settings)";
  const genericCnameTarget = cf.cdnCnameTarget?.trim() || "CDN provider target hostname (from resource DNS settings)";

  const yandexDnsStep: CdnInstructionStep = {
    id: "dns-cname",
    title: "DNS CNAME (DNS-only / grey cloud)",
    body: `After the CDN resource is created, open Overview → DNS settings, copy the *.topology.gslb.yccdn.ru CNAME target, and create an unproxied CNAME for your delivery hostname.`,
    copyValues: [
      { label: "Record type", value: "CNAME" },
      { label: "Name / host", value: domain.split(".")[0] === domain ? "@" : domain.replace(/\.[^.]+\.[^.]+$/, "") },
      { label: "Target", value: yandexCnameTarget },
    ],
  };

  const genericDnsStep: CdnInstructionStep = {
    id: "dns-cname",
    title: "DNS CNAME (DNS-only / grey cloud)",
    body: `Create an unproxied (grey cloud) CNAME record for your delivery hostname pointing at the CDN provider target from the resource DNS settings.`,
    copyValues: [
      { label: "Record type", value: "CNAME" },
      { label: "Name / host", value: domain.split(".")[0] === domain ? "@" : domain.replace(/\.[^.]+\.[^.]+$/, "") },
      { label: "Target", value: genericCnameTarget },
    ],
  };

  const probePath = cdnProbeRemotePath(config);
  const sharedTailSteps: CdnInstructionStep[] = [
    {
      id: "verify-lockdown",
      title: "Verify then lock down",
      body: `Run bash ${probePath} on the exit host (or use the API probe). When HTTPS requests with X-Edge-Token succeed, switch origin lockdown to enforced in VPN Manager.`,
    },
  ];

  let providerSteps: CdnInstructionStep[] = [];
  if (cf.provider === "yandex-cdn") {
    providerSteps = [
      {
        id: "yandex-cert",
        title: "Certificate Manager — Let's Encrypt first",
        body:
          "Yandex Cloud CDN has no in-wizard Let's Encrypt toggle. In Certificate Manager create a managed Let's Encrypt certificate for the delivery domain, complete DNS validation, and wait until status is Issued.",
      },
      {
        id: "yandex-origin-group",
        title: "Origin group (Server type)",
        body:
          "Cloud CDN → Origin groups → Create. Origin type Server (not Custom source), Priority Active, origin domain name = exit public IPv4 over HTTPS.",
        copyValues: [
          { label: "Origin IP", value: originIp },
          { label: "Origin type", value: "Server" },
        ],
      },
      {
        id: "yandex-resource-main",
        title: "CDN resource — main settings",
        body: "Content query From origin group, Origin request protocol HTTPS, Host header Primary domain name, Domain name = delivery hostname.",
        copyValues: [{ label: "Delivery domain", value: domain }],
      },
      {
        id: "yandex-resource-tls",
        title: "CDN resource — TLS",
        body:
          "Certificate type Use from Certificate Manager (select Issued cert), TLS security profile Compatible (TLSv1.2+), Redirect clients Don't use.",
      },
      {
        id: "yandex-caching",
        title: "Disable caching and GZip",
        body: "CDN caching OFF, Browser caching OFF, Query parameter caching Do not cache, GZip unticked (do not compress encrypted tunnel traffic at the edge).",
      },
      {
        id: "yandex-headers",
        title: "Origin headers and allowed methods",
        body:
          "Origin request header X-Edge-Token (static). Allowed methods GET, HEAD, OPTIONS. There is no WebSockets toggle in Yandex Cloud CDN — upgrades work without enabling a switch.",
        copyValues: [
          { label: "Header name", value: "X-Edge-Token" },
          { label: "Header value", value: tokenDisplay, secret: !reveal },
          { label: "Allowed methods", value: "GET, HEAD, OPTIONS" },
        ],
      },
      yandexDnsStep,
      ...sharedTailSteps,
    ];
  } else if (cf.provider === "vk-cdn") {
    const sharedCdnSteps: CdnInstructionStep[] = [
      {
        id: "origin-https",
        title: "Origin HTTPS",
        body: "Set origin protocol to HTTPS, origin address to your exit public IPv4, SNI and Host header to the delivery domain.",
        copyValues: [
          { label: "Origin IP", value: originIp },
          { label: "Origin SNI / Host", value: domain },
        ],
      },
      {
        id: "origin-header",
        title: "Static origin request header",
        body: "Add a static header the CDN sends on every origin request. Nginx maps this to $edge_ok (values 0/1 only in logs).",
        copyValues: [
          { label: "Header name", value: "X-Edge-Token" },
          { label: "Header value", value: tokenDisplay, secret: !reveal },
        ],
      },
      {
        id: "cache-gzip",
        title: "Caching and compression",
        body: "Disable edge caching for the XHTTP path and disable gzip/Brotli on the CDN resource (binary tunnel).",
      },
    ];
    providerSteps = [
      {
        id: "vk-create",
        title: "VK Cloud CDN",
        body: "Create a CDN resource pointing at the origin IP; disable cache and compression on the XHTTP path.",
      },
      {
        id: "vk-methods",
        title: "HTTP methods",
        body: "Allow GET (and HEAD). If POST is blocked at the edge, keep uplinkHTTPMethod on GET with uplinkDataPlacement header (default).",
      },
      genericDnsStep,
      ...sharedCdnSteps,
      ...sharedTailSteps,
    ];
  } else {
    const sharedCdnSteps: CdnInstructionStep[] = [
      {
        id: "origin-https",
        title: "Origin HTTPS",
        body: "Set origin protocol to HTTPS, origin address to your exit public IPv4, SNI and Host header to the delivery domain.",
        copyValues: [
          { label: "Origin IP", value: originIp },
          { label: "Origin SNI / Host", value: domain },
        ],
      },
      {
        id: "origin-header",
        title: "Static origin request header",
        body: "Add a static header the CDN sends on every origin request. Nginx maps this to $edge_ok (values 0/1 only in logs).",
        copyValues: [
          { label: "Header name", value: "X-Edge-Token" },
          { label: "Header value", value: tokenDisplay, secret: !reveal },
        ],
      },
      {
        id: "cache-gzip",
        title: "Caching and compression",
        body: "Disable edge caching for the XHTTP path and disable gzip/Brotli on the CDN resource (binary tunnel).",
      },
    ];
    providerSteps = [
      {
        id: "generic-cdn",
        title: "Generic HTTP(S) CDN",
        body: "Point the CDN origin at HTTPS://origin with correct SNI/Host, disable caching and compression, forward X-Edge-Token.",
      },
      genericDnsStep,
      ...sharedCdnSteps,
      ...sharedTailSteps,
    ];
  }

  return {
    provider: cf.provider,
    deliveryDomain: domain,
    originLockdown: cf.originLockdown,
    clientCompatibilityNote:
      "CDN fallback requires Xray-core 25.8+ / 26.x (vlessenc + XHTTP GET/header), e.g. recent Throne, v2rayN, Happ, Hiddify. Sing-box and Clash-family clients receive relay paths only; CDN link stays in base64 subscription for capable apps.",
    privacyNote:
      "Use CDN paths as fallback under strict mobile whitelists (БС mode). Expect additional latency and provider visibility on CDN traffic.",
    steps: providerSteps,
  };
}