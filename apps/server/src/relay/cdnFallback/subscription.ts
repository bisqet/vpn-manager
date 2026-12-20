import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { relayProfileName, shareLinkFragment } from "../relayProfileNames";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "../subscriptionBuild";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { activeCdnFallback, CDN_HEALTHCHECK_PROBE_DOMAINS } from "./schema";

function encodePath(path: string): string {
  return encodeURIComponent(path);
}

export function buildCdnVlessShareLink(input: {
  uuid: string;
  cdnDomain: string;
  path: string;
  clientEncryption: string | undefined;
  vlessencEnabled: boolean;
  uplinkHTTPMethod: string;
  uplinkDataPlacement: string;
  scMaxEachPostBytes: number;
  scMinPostsIntervalMs: number;
  displayName: string;
  /** Readable profile name for the #fragment (defaults to "<displayName>-cdn"). */
  profileName?: string;
}): string {
  const q = new URLSearchParams({
    security: "tls",
    sni: input.cdnDomain,
    fp: "chrome",
    alpn: "h2",
    type: "xhttp",
    host: input.cdnDomain,
    path: encodePath(input.path),
    mode: "packet-up",
  });
  if (input.vlessencEnabled && input.clientEncryption) {
    q.set("encryption", input.clientEncryption);
  } else {
    q.set("encryption", "none");
  }
  const extra = {
    uplinkHTTPMethod: input.uplinkHTTPMethod,
    uplinkDataPlacement: input.uplinkDataPlacement,
    scMaxEachPostBytes: input.scMaxEachPostBytes,
    scMinPostsIntervalMs: input.scMinPostsIntervalMs,
  };
  q.set("extra", JSON.stringify(extra));
  return `vless://${input.uuid}@${input.cdnDomain}:443?${q.toString()}${shareLinkFragment(input.profileName ?? `${input.displayName}-cdn`)}`;
}

/** Augment subscriber artifacts with CDN fallback profile when enabled. */
export function applyCdnFallbackToSubscriberArtifacts(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  input: { displayName: string; token: string },
  built: RelaySubscriberArtifacts,
): RelaySubscriberArtifacts {
  const cf = activeCdnFallback(config);
  if (!cf || !secrets.cdnVlessencClientEncryption) return built;

  const uuid = normalizeVlessUuid(input.token);
  const link = buildCdnVlessShareLink({
    uuid,
    cdnDomain: cf.deliveryDomain!,
    path: cf.xhttpPath,
    clientEncryption: secrets.cdnVlessencClientEncryption,
    vlessencEnabled: cf.vlessencEnabled,
    uplinkHTTPMethod: cf.uplinkHTTPMethod,
    uplinkDataPlacement: cf.uplinkDataPlacement,
    scMaxEachPostBytes: cf.scMaxEachPostBytes,
    scMinPostsIntervalMs: cf.scMinPostsIntervalMs,
    displayName: input.displayName,
    profileName: relayProfileName(config, input.displayName, "cdn"),
  });

  const plain = Buffer.from(built.linksB64Lines, "base64").toString("utf8").trim();
  const lines = plain ? plain.split("\n").filter(Boolean) : [];
  lines.push(link);
  const linksB64Lines = encodeSubTxtBody(lines.join("\n"));

  const xray = structuredClone(built.xray) as Record<string, unknown>;
  const singbox = structuredClone(built.singbox) as Record<string, unknown>;

  const outbounds = xray.outbounds as Record<string, unknown>[] | undefined;
  if (outbounds && !outbounds.some((o) => o.tag === "cdn")) {
    outbounds.push({
      tag: "cdn",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: cf.deliveryDomain,
            port: 443,
            users: [
              {
                id: uuid,
                encryption: cf.vlessencEnabled ? secrets.cdnVlessencClientEncryption : "none",
              },
            ],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "tls",
        tlsSettings: { serverName: cf.deliveryDomain, alpn: ["h2"], fingerprint: "chrome" },
        xhttpSettings: {
          path: cf.xhttpPath,
          host: cf.deliveryDomain,
          mode: "packet-up",
          extra: {
            uplinkHTTPMethod: cf.uplinkHTTPMethod,
            uplinkDataPlacement: cf.uplinkDataPlacement,
            scMaxEachPostBytes: cf.scMaxEachPostBytes,
            scMinPostsIntervalMs: cf.scMinPostsIntervalMs,
          },
        },
      },
    });
    outbounds.push({
      tag: "cdn-hc-delay",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: cf.deliveryDomain,
            port: 443,
            users: [
              {
                id: uuid,
                encryption: cf.vlessencEnabled ? secrets.cdnVlessencClientEncryption : "none",
              },
            ],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "tls",
        tlsSettings: { serverName: cf.deliveryDomain, alpn: ["h2"], fingerprint: "chrome" },
        xhttpSettings: {
          path: cf.xhttpPath,
          host: cf.deliveryDomain,
          mode: "packet-up",
          extra: {
            uplinkHTTPMethod: cf.uplinkHTTPMethod,
            uplinkDataPlacement: cf.uplinkDataPlacement,
            scMaxEachPostBytes: cf.scMaxEachPostBytes,
            scMinPostsIntervalMs: cf.healthcheckDelayMs,
          },
        },
      },
    });
  }

  const routing = xray.routing as { rules?: Record<string, unknown>[]; balancers?: Record<string, unknown>[] } | undefined;
  if (routing?.balancers?.length) {
    const auto = routing.balancers.find((b) => b.tag === "auto") as { selector?: string[] } | undefined;
    if (auto?.selector && !auto.selector.includes("cdn")) {
      auto.selector.push("cdn");
    }
    const obs = xray.observatory as { subjectSelector?: string[] } | undefined;
    if (obs?.subjectSelector && !obs.subjectSelector.includes("cdn")) {
      obs.subjectSelector.push("cdn");
    }
    const hcDomains = CDN_HEALTHCHECK_PROBE_DOMAINS.map((d) => `domain:${d}`);
    routing.rules = routing.rules ?? [];
    routing.rules.unshift({
      type: "field",
      domain: hcDomains,
      outboundTag: "cdn-hc-delay",
    });
  }

  const sbOut = singbox.outbounds as Record<string, unknown>[] | undefined;
  if (sbOut && !sbOut.some((o) => o.tag === "cdn")) {
    sbOut.push({
      type: "vless",
      tag: "cdn",
      server: cf.deliveryDomain,
      server_port: 443,
      uuid,
      flow: "",
      tls: {
        enabled: true,
        server_name: cf.deliveryDomain,
        alpn: ["h2"],
        utls: { enabled: true, fingerprint: "chrome" },
      },
      transport: {
        type: "xhttp",
        path: cf.xhttpPath,
        mode: "packet-up",
      },
    });
    const urltest = sbOut.find((o) => o.tag === "auto");
    if (urltest && Array.isArray((urltest as { outbounds?: string[] }).outbounds)) {
      (urltest as { outbounds: string[] }).outbounds.push("cdn");
    }
  }

  const bundle = buildUserSubscriptionBundle({
    name: input.displayName,
    token: input.token,
    upload: 0,
    download: 0,
    total: 0,
    expire: 0,
    subTxtBody: linksB64Lines,
    xray,
    singbox,
    clash: built.clash,
  });

  return {
    ...built,
    linksB64Lines,
    xray: xray as Record<string, unknown>,
    singbox: singbox as Record<string, unknown>,
    bundle,
  };
}

export function supportsCdnFallbackUserAgent(ua: string | null | undefined): boolean {
  const rules = [/sing-box|singbox|hiddify|throne|v2rayn|v2rayng|happ|incy/i];
  const negative = /clash|mihomo|stash|flclash|meta\//i;
  const s = ua ?? "";
  if (negative.test(s)) return false;
  return rules.some((r) => r.test(s)) || s.length === 0;
}