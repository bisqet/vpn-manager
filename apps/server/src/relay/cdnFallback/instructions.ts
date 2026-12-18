import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { maskSecret } from "./secrets";
import { activeCdnFallback } from "./schema";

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
  const cnameTarget = cf.cdnCnameTarget?.trim() || "<CDN provider GSLB hostname>";

  const dnsSteps: CdnInstructionStep = {
    id: "dns-cname",
    title: "DNS (registrar or Cloudflare)",
    body: `Create a CNAME for your delivery hostname pointing at the CDN provider edge pool.`,
    copyValues: [
      { label: "Record type", value: "CNAME" },
      { label: "Name / host", value: domain.split(".")[0] === domain ? "@" : domain.replace(/\.[^.]+\.[^.]+$/, "") },
      { label: "Target", value: cnameTarget },
    ],
  };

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
    {
      id: "verify-lockdown",
      title: "Verify then lock down",
      body: `Run /usr/local/sbin/vpn-cdn-probe.sh on the exit host (or use the API probe). When HTTPS requests with X-Edge-Token succeed, switch origin lockdown to enforced in VPN Manager.`,
    },
  ];

  let providerSteps: CdnInstructionStep[] = [];
  if (cf.provider === "yandex-cdn") {
    providerSteps = [
      {
        id: "yandex-create",
        title: "Yandex Cloud CDN resource",
        body: `Create a CDN resource with origin ${originIp}, caching off, gzip off.`,
      },
      {
        id: "yandex-tls",
        title: "TLS certificate",
        body:
          "Issue a certificate in Yandex Certificate Manager for the delivery domain, or upload Let's Encrypt fullchain.pem / privkey.pem from the exit host if DNS validation stalls.",
      },
      ...sharedCdnSteps,
    ];
  } else if (cf.provider === "vk-cdn") {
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
      ...sharedCdnSteps,
    ];
  } else {
    providerSteps = [
      {
        id: "generic-cdn",
        title: "Generic HTTP(S) CDN",
        body: "Point the CDN origin at HTTPS://origin with correct SNI/Host, disable caching and compression, forward X-Edge-Token.",
      },
      ...sharedCdnSteps,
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
    steps: [dnsSteps, ...providerSteps],
  };
}