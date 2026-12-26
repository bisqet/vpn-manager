/** Resolve a public guide screenshot URL for both `/` and secret-prefixed deployments. */
export function yandexGuideImageUrl(filename: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");
  return `${base}guides/yandex-cdn/${filename}`;
}

export type YandexGuideScreenshot = {
  filename: string;
  alt: string;
};

export type YandexGuideStep = {
  id: string;
  title: string;
  caption: string;
  screenshot: YandexGuideScreenshot;
};

export const YANDEX_CDN_GUIDE_STEPS: YandexGuideStep[] = [
  {
    id: "cert-manager",
    title: "Issue a Let's Encrypt certificate first",
    caption:
      "In Certificate Manager, create a managed Let's Encrypt certificate with DNS validation and wait until status is Issued before creating the CDN resource.",
    screenshot: {
      filename: "01-cert-manager.png",
      alt: "Yandex Certificate Manager: create managed Let's Encrypt certificate with DNS validation",
    },
  },
  {
    id: "origin-group",
    title: "Create an origin group",
    caption:
      "In Cloud CDN → Origin groups, create a group with Origin type Server (not Custom source) and Priority Active.",
    screenshot: {
      filename: "02-origin-group-create.png",
      alt: "Yandex Cloud CDN origin group creation form",
    },
  },
  {
    id: "resource-main",
    title: "Create CDN resource — main settings",
    caption:
      "Content query From origin group, Origin request protocol HTTPS, Host header Primary domain name, and your CDN delivery subdomain as Domain name.",
    screenshot: {
      filename: "03-resource-step1-main.png",
      alt: "Yandex CDN resource wizard step 1 main settings",
    },
  },
  {
    id: "resource-tls",
    title: "TLS and security",
    caption:
      "Certificate type Use from Certificate Manager (select your Issued cert), TLS profile Compatible (TLSv1.2+), Redirect clients Don't use, then Continue.",
    screenshot: {
      filename: "04-resource-step1-tls.png",
      alt: "Yandex CDN resource wizard TLS and security settings",
    },
  },
  {
    id: "caching",
    title: "Disable caching and GZip",
    caption:
      "Turn CDN caching OFF, Browser caching OFF, Query parameter caching Do not cache, and leave GZip unticked (compression hurts encrypted tunnel latency).",
    screenshot: {
      filename: "05-resource-step2-caching.png",
      alt: "Yandex CDN resource wizard caching settings",
    },
  },
  {
    id: "headers",
    title: "HTTP headers and allowed methods",
    caption:
      "Add origin request header X-Edge-Token with your edge token. Set Allowed methods to GET, HEAD, OPTIONS. Yandex Cloud CDN has no WebSocket toggle — upgrades work natively.",
    screenshot: {
      filename: "06-resource-step3-headers.png",
      alt: "Yandex CDN resource wizard HTTP headers and methods",
    },
  },
  {
    id: "dns-cname",
    title: "Add DNS CNAME record",
    caption:
      "On the resource Overview → DNS settings, copy the *.topology.gslb.yccdn.ru CNAME target and create a DNS-only (grey cloud / unproxied) CNAME at your DNS provider.",
    screenshot: {
      filename: "07-resource-overview-dns.png",
      alt: "Yandex CDN resource DNS settings with GSLB CNAME target",
    },
  },
];