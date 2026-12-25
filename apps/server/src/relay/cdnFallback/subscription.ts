import { normalizeVlessUuid } from "../relayPanelClientMerge";
import type { RelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { includeRelayProfileKind } from "../chainEnabledRelayProfiles";
import { relayProfileName, shareLinkFragment, type RelayProfileKind } from "../relayProfileNames";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "../subscriptionBuild";
import type { RelayPairConfig, RelayPairSecrets } from "../types";
import { activeCdnFallback, CDN_HEALTHCHECK_PROBE_DOMAINS } from "./schema";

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
  /** Readable profile name for the #fragment (defaults to "<displayName> whitelist bypass"). */
  profileName?: string;
}): string {
  const q = new URLSearchParams({
    security: "tls",
    sni: input.cdnDomain,
    fp: "chrome",
    alpn: "h2",
    type: "xhttp",
    host: input.cdnDomain,
    path: input.path,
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
  return `vless://${input.uuid}@${input.cdnDomain}:443?${q.toString()}${shareLinkFragment(input.profileName ?? `${input.displayName} whitelist bypass`)}`;
}

/** Visible outbound tag for the whitelist-bypass profile in Hiddify configs. */
export const CDN_CLIENT_TAG = "whitelist bypass";

/** Augment subscriber artifacts with CDN fallback profile when enabled. */
export function applyCdnFallbackToSubscriberArtifacts(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  input: { displayName: string; token: string },
  built: RelaySubscriberArtifacts,
  profileKindFilter?: ReadonlySet<RelayProfileKind>,
): RelaySubscriberArtifacts {
  const cf = activeCdnFallback(config);
  if (
    !cf ||
    (cf.vlessencEnabled && !secrets.cdnVlessencClientEncryption) ||
    !includeRelayProfileKind(profileKindFilter, "cdn")
  ) {
    return built;
  }

  const uuid = normalizeVlessUuid(input.token);
  const cdnProfileName = relayProfileName(config, input.displayName, "cdn");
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
    profileName: cdnProfileName,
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

  // Upstream sing-box does not support XHTTP transport; omit CDN outbound from singbox.json so sing-box check stays valid.
  // HiddifyNext's sing-box fork supports XHTTP + vlessenc; build hiddify.json with the CDN outbound included.
  const hiddify = structuredClone(singbox) as Record<string, unknown>;
  const hOutbounds = hiddify.outbounds as Record<string, unknown>[] | undefined;
  if (hOutbounds && !hOutbounds.some((o) => o.tag === CDN_CLIENT_TAG)) {
    const hiddifyCdn: Record<string, unknown> = {
      type: "vless",
      tag: CDN_CLIENT_TAG,
      server: cf.deliveryDomain,
      server_port: 443,
      uuid,
      ...(cf.vlessencEnabled && secrets.cdnVlessencClientEncryption
        ? { encryption: secrets.cdnVlessencClientEncryption }
        : {}),
      tls: {
        enabled: true,
        server_name: cf.deliveryDomain,
        alpn: ["h2"],
        utls: { enabled: true, fingerprint: "chrome" },
      },
      transport: {
        type: "xhttp",
        mode: "packet-up",
        host: cf.deliveryDomain,
        path: cf.xhttpPath,
        sc_max_each_post_bytes: `${cf.scMaxEachPostBytes}-${cf.scMaxEachPostBytes}`,
        sc_min_posts_interval_ms: `${cf.scMinPostsIntervalMs}-${cf.scMinPostsIntervalMs}`,
        uplink_http_method: cf.uplinkHTTPMethod,
        uplink_data_placement: cf.uplinkDataPlacement,
      },
      packet_encoding: "xudp",
    };
    const di = hOutbounds.findIndex((o) => o.tag === "direct");
    if (di >= 0) hOutbounds.splice(di, 0, hiddifyCdn);
    else hOutbounds.push(hiddifyCdn);
    for (const grp of hOutbounds) {
      if ((grp.type === "selector" || grp.type === "urltest") && Array.isArray(grp.outbounds)) {
        if (!grp.outbounds.includes(CDN_CLIENT_TAG)) {
          grp.outbounds.push(CDN_CLIENT_TAG);
        }
      }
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
    hiddify,
    clash: built.clash,
  });

  return {
    ...built,
    linksB64Lines,
    xray: xray as Record<string, unknown>,
    singbox: singbox as Record<string, unknown>,
    hiddify,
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