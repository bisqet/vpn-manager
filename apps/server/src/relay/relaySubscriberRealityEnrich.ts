import { normalizeVlessUuid } from "./relayPanelClientMerge";
import {
  buildXhttpH3ShareLink,
  buildXrayLeastLoadBalancer,
  HY2_PORT,
  HY2B_PORT,
  TCP_REALITY_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_REALITY_PORT,
  XHTTP_SELFSTEAL_PORT,
  type RelaySubscriberArtifacts,
} from "./relayExitSubscriptionBuild";
import { clientEntryPort, XHTTP_H3_PORT } from "./relayProfilePorts";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "./subscriptionBuild";
import { applyCdnFallbackToSubscriberArtifacts } from "./cdnFallback/subscription";
import { activeCdnFallback } from "./cdnFallback/schema";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  DEFAULT_XHTTP_REALITY_SNI,
} from "./relaySidecarAuth";
import {
  cloneVlessLinkToPort443,
  duplicateSingboxOutboundFor443,
  duplicateXrayOutboundFor443,
} from "./sni443/subscriptionLinks";
import {
  resolveSni443PurposeSnis,
  sni443PurposeForSubscriberProfile,
  type Sni443SniResolveOpts,
} from "./sni443/sni443PurposeSnis";
import type { Sni443TcpProtocol } from "./sni443/constants";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { includeRelayProfileKind } from "./chainEnabledRelayProfiles";
import {
  buildRelayClashConfig,
  relayProfileName,
  resolveSidecarTls,
  shareLinkFragment,
  type RelayProfileKind,
} from "./relayProfileNames";
import { needsSidecarCertPin } from "./sidecarCertPin";

export const E2E_STUB_RU_DOMAIN = "stub-ru.e2e";
export const E2E_STUB_FOREIGN_DOMAIN = "stub-foreign.e2e";

/** Outbounds added by {@link applyCdnFallbackToSubscriberArtifacts}, not enrich-managed exit profiles. */
const CDN_FALLBACK_OUTBOUND_TAGS = new Set(["cdn", "cdn-hc-delay"]);

function cdnFallbackWillApply(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  filter?: ReadonlySet<RelayProfileKind>,
): boolean {
  const cf = activeCdnFallback(config);
  if (!cf || !includeRelayProfileKind(filter, "cdn")) return false;
  if (cf.vlessencEnabled && !secrets.cdnVlessencClientEncryption) return false;
  return true;
}

const SELFSTEAL_XMUX_EXTRA = {
  xmux: {
    maxConcurrency: "",
    maxConnections: 2,
    cMaxReuseTimes: 0,
    hMaxRequestTimes: "600-900",
    hMaxReusableSecs: "1800-3000",
    hKeepAlivePeriod: 0,
  },
};

function vlessRealityLink(input: {
  uuid: string;
  host: string;
  port: number;
  publicKeyB64: string;
  shortId: string;
  sni: string;
  network: "tcp" | "xhttp";
  name: string;
  flow?: string;
  encryption?: string;
  fingerprint?: string;
  path?: string;
  mode?: string;
  extra?: Record<string, unknown>;
}): string {
  const q = new URLSearchParams({
    encryption: input.encryption ?? "none",
    security: "reality",
    type: input.network,
    pbk: input.publicKeyB64,
    sid: input.shortId,
    sni: input.sni,
    fp: input.fingerprint ?? "chrome",
    spx: "/",
  });
  if (input.flow) {
    q.set("flow", input.flow);
  }
  if (input.network === "xhttp") {
    q.set("path", input.path ?? "/");
    if (input.mode) q.set("mode", input.mode);
    if (input.extra) q.set("extra", JSON.stringify(input.extra));
  }
  return `vless://${input.uuid}@${input.host}:${input.port}?${q.toString()}${shareLinkFragment(input.name)}`;
}

function appendE2eRuDirectRules(xray: Record<string, unknown>): void {
  const routing = xray.routing as { rules: Record<string, unknown>[] } | undefined;
  if (!routing?.rules) return;
  const i = routing.rules.findIndex((r) => "balancerTag" in r);
  if (i < 0) return;
  routing.rules.splice(i, 0, {
    type: "field",
    domain: [`domain:${E2E_STUB_RU_DOMAIN}`],
    outboundTag: "direct",
  });
}

function appendE2eRuSingboxRule(singbox: Record<string, unknown>): void {
  const route = singbox.route as { rules: Record<string, unknown>[] } | undefined;
  if (!route?.rules) return;
  route.rules.unshift({
    domain_suffix: [E2E_STUB_RU_DOMAIN],
    outbound: "direct",
  });
}

/** Fill reality client params and managed exit Xray profiles on share links + outbounds. */
export function enrichRelaySubscriberArtifacts(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  input: { displayName: string; token: string; profileKindFilter?: ReadonlySet<RelayProfileKind> },
  built: RelaySubscriberArtifacts,
  sni443Resolve?: Sni443SniResolveOpts,
): RelaySubscriberArtifacts {
  const filter = input.profileKindFilter;
  const host = config.entryAddresses.ipv4;
  const materials = secrets.panelRealityByTag;
  if (!materials) return built;

  const vision = materials["relay-vision"];
  const selfsteal = materials["relay-selfsteal"];
  const xhttpRel = materials["relay-xhttp-reality"];
  const tcpRel = materials["relay-tcp-reality"];
  const panelXhttp = materials["relay-xhttp"] ?? materials["relay-yahoo_slitok"];
  const uuid = normalizeVlessUuid(input.token);
  const sni443On = config.sni443?.enabled === true;
  const purposeSnis = sni443On ? resolveSni443PurposeSnis(config, sni443Resolve) : null;
  const visionSni = DEFAULT_VISION_REALITY_SNI;
  const xhttpRealitySni = DEFAULT_XHTTP_REALITY_SNI;
  const tcpRealitySni = DEFAULT_TCP_REALITY_SNI;

  const obfs = secrets.hy2ObfsPassword?.trim();
  if (!obfs) {
    throw new Error("subscriber enrich: missing hy2ObfsPassword in pair secrets");
  }
  const obfsB = secrets.hy2ObfsPasswordB?.trim() || undefined;
  const sidecarTls = resolveSidecarTls(config);
  const sidecarPin = needsSidecarCertPin(config) ? config.sidecarCertSha256?.trim() : undefined;
  const hy2InsecureQuery = sidecarTls.verified ? "" : "&insecure=1";
  const tuicInsecureQuery = sidecarTls.verified ? "" : "&allow_insecure=1";
  const hy2Auth = `${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}`;
  const vlessenc = secrets.exitXrayVlessencEncryption?.trim() || undefined;
  const exitXrayEnabled = !config.adoption && process.env.RELAY_E2E_LOCAL_XRAY !== "1" && config.relayE2eDockerMode !== true;
  const selfstealSni = sidecarTls.verified
    ? sidecarTls.hy2Sni
    : (config.exitAddresses.tlsName ?? "relay.example");
  const hy2Port = clientEntryPort(config, "hy2", HY2_PORT);
  const hy2bPort = clientEntryPort(config, "hy2b", HY2B_PORT);
  const tuicPort = clientEntryPort(config, "tuic", TUIC_PORT);
  const visionPort = clientEntryPort(config, "vision", VISION_PORT);
  const selfstealPort = clientEntryPort(config, "selfsteal", XHTTP_SELFSTEAL_PORT);
  const xhttpRealityPort = clientEntryPort(
    config,
    "xreality",
    config.ratholeServices?.find((s) => s.name === "xreality")?.entryBindPort ?? XHTTP_REALITY_PORT,
  );
  const tcpRealityPort = clientEntryPort(config, "yahoo", TCP_REALITY_PORT);
  const panelXhttpPort = clientEntryPort(config, "yahoo_slitok", 42801);

  const lines: string[] = [];
  const sni443ForProfile = (profile: Parameters<typeof sni443PurposeForSubscriberProfile>[0]): string | undefined => {
    if (!purposeSnis) return undefined;
    return purposeSnis[sni443PurposeForSubscriberProfile(profile)];
  };
  const pushLine = (link: string, profile?: Parameters<typeof sni443PurposeForSubscriberProfile>[0]) => {
    if (sni443On && link.startsWith("vless://") && profile) {
      const sni443 = sni443ForProfile(profile);
      if (sni443) lines.push(cloneVlessLinkToPort443(link, sni443));
    }
    lines.push(link);
  };
  if (obfsB && includeRelayProfileKind(filter, "hysteria2b")) {
    lines.push(
      `hysteria2://${hy2Auth}@${host}:${hy2bPort}/?obfs=salamander&obfs-password=${encodeURIComponent(obfsB)}&sni=${encodeURIComponent(sidecarTls.hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2b"))}`,
    );
  }
  const h3Port = clientEntryPort(config, "h3", XHTTP_H3_PORT);
  if (exitXrayEnabled && vlessenc && includeRelayProfileKind(filter, "xhttpH3")) {
    lines.push(
      buildXhttpH3ShareLink({
        uuid,
        host,
        encryption: vlessenc,
        sni: sidecarTls.hy2Sni,
        verified: sidecarTls.verified,
        pinnedCertSha256: sidecarPin,
        name: relayProfileName(config, input.displayName, "xhttpH3"),
        port: h3Port,
      }),
    );
  }
  if (includeRelayProfileKind(filter, "hysteria2")) {
    lines.push(
      `hysteria2://${hy2Auth}@${host}:${hy2Port}/?obfs=salamander&obfs-password=${encodeURIComponent(obfs)}&sni=${encodeURIComponent(sidecarTls.hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2"))}`,
    );
  }
  if (includeRelayProfileKind(filter, "tuic")) {
    lines.push(
      `tuic://${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}@${host}:${tuicPort}/?sni=${encodeURIComponent(sidecarTls.tuicSni)}&alpn=h3&congestion_control=bbr&udp_relay_mode=native${tuicInsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "tuic"))}`,
    );
  }
  if (exitXrayEnabled && selfsteal && vlessenc && includeRelayProfileKind(filter, "xhttpSelfsteal")) {
    pushLine(
      vlessRealityLink({
        uuid,
        host,
        port: selfstealPort,
        publicKeyB64: selfsteal.publicKeyB64,
        shortId: selfsteal.shortIds[0] ?? "",
        sni: selfstealSni,
        network: "xhttp",
        flow: "xtls-rprx-vision",
        encryption: vlessenc,
        fingerprint: "firefox",
        path: "/api/v2/sync",
        mode: "stream-one",
        extra: SELFSTEAL_XMUX_EXTRA,
        name: relayProfileName(config, input.displayName, "xhttpSelfsteal"),
      }),
      "xhttpSelfsteal",
    );
  }
  if (exitXrayEnabled && xhttpRel && includeRelayProfileKind(filter, "xhttpReality")) {
    pushLine(
      vlessRealityLink({
        uuid,
        host,
        port: xhttpRealityPort,
        publicKeyB64: xhttpRel.publicKeyB64,
        shortId: xhttpRel.shortIds[0] ?? "",
        sni: xhttpRealitySni,
        network: "xhttp",
        fingerprint: "firefox",
        path: "/assets/chunk",
        mode: "auto",
        name: relayProfileName(config, input.displayName, "xhttpReality"),
      }),
      "xhttpReality",
    );
  }
  if (vision && includeRelayProfileKind(filter, "vision")) {
    pushLine(
      vlessRealityLink({
        uuid,
        host,
        port: visionPort,
        publicKeyB64: vision.publicKeyB64,
        shortId: vision.shortIds[0] ?? "",
        sni: visionSni,
        network: "tcp",
        flow: "xtls-rprx-vision",
        name: relayProfileName(config, input.displayName, "vision"),
      }),
      "vision",
    );
  }
  if (exitXrayEnabled && tcpRel && includeRelayProfileKind(filter, "tcpReality")) {
    pushLine(
      vlessRealityLink({
        uuid,
        host,
        port: tcpRealityPort,
        publicKeyB64: tcpRel.publicKeyB64,
        shortId: tcpRel.shortIds[0] ?? "",
        sni: tcpRealitySni,
        network: "tcp",
        fingerprint: "chrome",
        name: relayProfileName(config, input.displayName, "tcpReality"),
      }),
      "tcpReality",
    );
  }
  if (panelXhttp && includeRelayProfileKind(filter, "xhttp")) {
    pushLine(
      vlessRealityLink({
        uuid,
        host,
        port: panelXhttpPort,
        publicKeyB64: panelXhttp.publicKeyB64,
        shortId: panelXhttp.shortIds[0] ?? "",
        sni: visionSni,
        network: "xhttp",
        name: relayProfileName(config, input.displayName, "xhttp"),
      }),
      "vision",
    );
  }

  const linksB64Lines = encodeSubTxtBody(lines.join("\n"));
  const clash = buildRelayClashConfig({
    config,
    displayName: input.displayName,
    token: input.token,
    host,
    hy2bPort: obfsB && includeRelayProfileKind(filter, "hysteria2b") ? hy2bPort : undefined,
    hy2bObfsPassword: obfsB,
    hy2Port,
    tuicPort,
    visionPort,
    tcpRealityPort: exitXrayEnabled && tcpRel ? tcpRealityPort : undefined,
    obfsPassword: obfs,
    vlessUuid: uuid,
    includeVision: Boolean(vision) && includeRelayProfileKind(filter, "vision"),
    includeHysteria2: includeRelayProfileKind(filter, "hysteria2"),
    includeTuic: includeRelayProfileKind(filter, "tuic"),
    includeTcpReality: includeRelayProfileKind(filter, "tcpReality"),
    visionReality: vision
      ? { publicKeyB64: vision.publicKeyB64, shortId: vision.shortIds[0] ?? "", sni: visionSni }
      : undefined,
    tcpReality:
      exitXrayEnabled && tcpRel
        ? {
            publicKeyB64: tcpRel.publicKeyB64,
            shortId: tcpRel.shortIds[0] ?? "",
            sni: tcpRealitySni,
            fingerprint: "chrome",
          }
        : undefined,
    sni443Port443Variants: sni443On,
    sni443ClashServernames:
      sni443On && purposeSnis
        ? { vision: purposeSnis.vision, tcpReality: purposeSnis.yahoo }
        : undefined,
  });

  const xray = structuredClone(built.xray) as Record<string, unknown>;
  const singbox = structuredClone(built.singbox) as Record<string, unknown>;

  const outbounds = xray.outbounds as Record<string, unknown>[] | undefined;
  const insertXrayBeforeDirect = (ob: Record<string, unknown>) => {
    if (!outbounds) return;
    if (outbounds.some((o) => o.tag === ob.tag)) return;
    const di = outbounds.findIndex((o) => o.tag === "direct" || o.protocol === "freedom");
    if (di >= 0) outbounds.splice(di, 0, ob);
    else outbounds.push(ob);
  };

  if (vision && includeRelayProfileKind(filter, "vision")) {
    const visionOb = outbounds?.find((o) => o.tag === "vision");
    if (visionOb) {
      visionOb.streamSettings = {
        network: "tcp",
        security: "reality",
        realitySettings: {
          serverName: visionSni,
          fingerprint: "chrome",
          publicKey: vision.publicKeyB64,
          shortId: vision.shortIds[0] ?? "",
        },
      };
    }
    const singOutbounds = singbox.outbounds as Record<string, unknown>[] | undefined;
    const singVision = singOutbounds?.find((o) => o.tag === "vision");
    if (singVision) {
      singVision.tls = {
        enabled: true,
        server_name: visionSni,
        utls: { enabled: true, fingerprint: "chrome" },
        reality: {
          enabled: true,
          public_key: vision.publicKeyB64,
          short_id: vision.shortIds[0] ?? "",
        },
      };
    }
  }

  if (exitXrayEnabled && selfsteal && vlessenc && includeRelayProfileKind(filter, "xhttpSelfsteal")) {
    insertXrayBeforeDirect({
      tag: "xhttp-selfsteal",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: selfstealPort,
            users: [{ id: uuid, encryption: vlessenc, flow: "xtls-rprx-vision" }],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "reality",
        realitySettings: {
          serverName: selfstealSni,
          fingerprint: "firefox",
          publicKey: selfsteal.publicKeyB64,
          shortId: selfsteal.shortIds[0] ?? "",
          spiderX: "/",
        },
        xhttpSettings: {
          path: "/api/v2/sync",
          mode: "stream-one",
          extra: SELFSTEAL_XMUX_EXTRA,
        },
      },
    });
  }
  if (exitXrayEnabled && xhttpRel && includeRelayProfileKind(filter, "xhttpReality")) {
    insertXrayBeforeDirect({
      tag: "xhttp-reality",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: xhttpRealityPort,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "reality",
        realitySettings: {
          serverName: xhttpRealitySni,
          fingerprint: "firefox",
          publicKey: xhttpRel.publicKeyB64,
          shortId: xhttpRel.shortIds[0] ?? "",
          spiderX: "/",
        },
        xhttpSettings: {
          path: "/assets/chunk",
          mode: "auto",
        },
      },
    });
  }
  if (exitXrayEnabled && tcpRel && includeRelayProfileKind(filter, "tcpReality")) {
    insertXrayBeforeDirect({
      tag: "tcp-reality",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: tcpRealityPort,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: {
          serverName: tcpRealitySni,
          fingerprint: "chrome",
          publicKey: tcpRel.publicKeyB64,
          shortId: tcpRel.shortIds[0] ?? "",
          spiderX: "/",
        },
      },
    });

    const singOutbounds = singbox.outbounds as Record<string, unknown>[] | undefined;
    if (singOutbounds && !singOutbounds.some((o) => o.tag === "tcp-reality")) {
      const di = singOutbounds.findIndex((o) => o.tag === "direct");
      const tcpOb = {
        type: "vless",
        tag: "tcp-reality",
        server: host,
        server_port: tcpRealityPort,
        uuid,
        tls: {
          enabled: true,
          server_name: tcpRealitySni,
          utls: { enabled: true, fingerprint: "chrome" },
          reality: {
            enabled: true,
            public_key: tcpRel.publicKeyB64,
            short_id: tcpRel.shortIds[0] ?? "",
          },
        },
      };
      if (di >= 0) singOutbounds.splice(di, 0, tcpOb);
      else singOutbounds.push(tcpOb);
      for (const grp of singOutbounds) {
        if ((grp.type === "selector" || grp.type === "urltest") && Array.isArray(grp.outbounds)) {
          if (!grp.outbounds.includes("tcp-reality")) {
            grp.outbounds.push("tcp-reality");
          }
        }
      }
    }
  }
  if (panelXhttp && includeRelayProfileKind(filter, "xhttp")) {
    insertXrayBeforeDirect({
      tag: "xhttp",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: panelXhttpPort,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "reality",
        realitySettings: {
          serverName: visionSni,
          fingerprint: "chrome",
          publicKey: panelXhttp.publicKeyB64,
          shortId: panelXhttp.shortIds[0] ?? "",
        },
        xhttpSettings: { path: "/", host: visionSni, mode: "auto" },
      },
    });
  }

  const xrayTagSni443: Record<string, Sni443TcpProtocol | undefined> = {
    vision: "vision",
    "xhttp-reality": "xreality",
    "tcp-reality": "yahoo",
    "xhttp-selfsteal": "selfsteal",
  };
  if (sni443On && purposeSnis && outbounds) {
    for (const tag of ["vision", "xhttp-reality", "tcp-reality", "xhttp-selfsteal"] as const) {
      const ob = outbounds.find((o) => o.tag === tag);
      const purpose = xrayTagSni443[tag];
      if (ob && purpose) insertXrayBeforeDirect(duplicateXrayOutboundFor443(ob, purposeSnis[purpose]));
    }
    const singOutbounds = singbox.outbounds as Record<string, unknown>[] | undefined;
    if (singOutbounds) {
      for (const tag of ["vision", "tcp-reality"] as const) {
        const ob = singOutbounds.find((o) => o.tag === tag);
        const purpose = xrayTagSni443[tag];
        if (ob && purpose) {
          const dup = duplicateSingboxOutboundFor443(ob, purposeSnis[purpose]);
          const di = singOutbounds.findIndex((o) => o.tag === "direct");
          if (di >= 0) singOutbounds.splice(di, 0, dup);
          else singOutbounds.push(dup);
          for (const grp of singOutbounds) {
            if ((grp.type === "selector" || grp.type === "urltest") && Array.isArray(grp.outbounds)) {
              if (!grp.outbounds.includes(dup.tag)) grp.outbounds.push(dup.tag);
            }
          }
        }
      }
    }
  }

  // Keep Xray balancer & observatory in sync with all proxy tags
  if (outbounds) {
    const proxyTags = outbounds
      .filter((o) => o.protocol !== "freedom" && o.protocol !== "blackhole" && o.tag !== "direct")
      .map((o) => String(o.tag))
      .filter((tag) => !CDN_FALLBACK_OUTBOUND_TAGS.has(tag));
    const routing = xray.routing as
      | { balancers?: Record<string, unknown>[]; rules?: Record<string, unknown>[] }
      | undefined;
    const cdnOnlyBalancer =
      proxyTags.length === 0 && cdnFallbackWillApply(config, secrets, filter);
    if (routing) {
      if (proxyTags.length > 0) {
        routing.balancers = [buildXrayLeastLoadBalancer(proxyTags)];
      } else if (cdnOnlyBalancer) {
        routing.balancers = [buildXrayLeastLoadBalancer(["cdn"])];
      } else {
        delete routing.balancers;
        if (Array.isArray(routing.rules)) {
          routing.rules = routing.rules.filter((r) => !("balancerTag" in r));
        }
      }
    }
    const obs = xray.observatory as { subjectSelector?: string[] } | undefined;
    if (obs) {
      if (proxyTags.length > 0) {
        obs.subjectSelector = proxyTags;
      } else if (cdnOnlyBalancer) {
        obs.subjectSelector = ["cdn"];
      } else {
        delete obs.subjectSelector;
      }
    }
  }

  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
    appendE2eRuDirectRules(xray);
    appendE2eRuSingboxRule(singbox);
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
    clash,
  });

  const enriched = {
    ...built,
    linksB64Lines,
    xray,
    singbox,
    clash,
    bundle,
  };
  return applyCdnFallbackToSubscriberArtifacts(config, secrets, input, enriched, filter);
}
