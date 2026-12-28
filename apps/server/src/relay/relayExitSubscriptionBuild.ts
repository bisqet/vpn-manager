import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { pickSubscriptionFormat } from "./subscriptionUa";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "./subscriptionBuild";
import type { HopRoutingProfile } from "./chainRoutingCompile";
import { patchSingboxRuDirect, patchXrayRuDirect } from "./routingPatch";
import { applyCdnFallbackToSubscriberArtifacts } from "./cdnFallback/subscription";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { includeRelayProfileKind } from "./chainEnabledRelayProfiles";
import {
  buildRelayClashConfig,
  relayProfileName,
  resolveSidecarTls,
  shareLinkFragment,
  type ResolvedSidecarTls,
} from "./relayProfileNames";
import type { RelayProfileKind } from "./relayProfileNames";
import { clientEntryPort } from "./relayProfilePorts";
import { needsSidecarCertPin } from "./sidecarCertPin";

export type RelaySubscriberBuildInput = {
  displayName: string;
  token: string;
  trafficUpload?: number;
  trafficDownload?: number;
  trafficTotal?: number;
  trafficExpire?: number;
  /** Pre-built AWG client config text; served as separate file only. */
  amneziawgConfig?: string;
  /** When set, only these protocol profiles are included in generated client artifacts. */
  profileKindFilter?: ReadonlySet<RelayProfileKind>;
  /** Entry-hop routing profile applied to client subscription configs. */
  entryRouting?: HopRoutingProfile | null;
};

export type RelaySubscriberArtifacts = {
  linksB64Lines: string;
  xray: Record<string, unknown>;
  singbox: Record<string, unknown>;
  hiddify?: Record<string, unknown>;
  clash: Record<string, unknown>;
  amneziawgConfig: string | null;
  bundle: ReturnType<typeof buildUserSubscriptionBundle>;
};

import {
  HY2_PORT,
  HY2B_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_SELFSTEAL_PORT,
  XHTTP_REALITY_PORT,
  TCP_REALITY_PORT,
} from "./relayProfilePorts";

export {
  HY2_PORT,
  HY2B_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_SELFSTEAL_PORT,
  XHTTP_REALITY_PORT,
  TCP_REALITY_PORT,
};

function entryHost(config: RelayPairConfig): string {
  return config.entryAddresses.ipv4;
}

type SidecarPinnedXrayTls =
  | { include: true; tlsSettings: Record<string, unknown> }
  | { include: false };

/** TLS flags for hy2 / xhttp-h3 Xray outbounds on isolated self-signed pairs. */
export function resolveSidecarPinnedXrayTls(
  config: RelayPairConfig,
  sidecarTls: ResolvedSidecarTls,
  sni: string,
  alpn: string[],
): SidecarPinnedXrayTls {
  const base = { serverName: sni, alpn };
  if (sidecarTls.verified) {
    return { include: true, tlsSettings: { ...base, allowInsecure: false } };
  }
  if (needsSidecarCertPin(config)) {
    const pin = config.sidecarCertSha256?.trim();
    if (!pin) return { include: false };
    return { include: true, tlsSettings: { ...base, pinnedPeerCertSha256: pin } };
  }
  return { include: true, tlsSettings: { ...base, allowInsecure: true } };
}

export function buildXrayHy2Outbound(input: {
  tag: string;
  host: string;
  port: number;
  auth: string;
  obfsPassword: string;
  tlsSettings: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    tag: input.tag,
    protocol: "hysteria",
    settings: {
      version: 2,
      address: input.host,
      port: input.port,
    },
    streamSettings: {
      network: "hysteria",
      security: "tls",
      tlsSettings: input.tlsSettings,
      hysteriaSettings: {
        version: 2,
        auth: input.auth,
      },
      finalmask: {
        udp: [
          {
            type: "salamander",
            settings: {
              password: input.obfsPassword,
            },
          },
        ],
      },
    },
  };
}

export function buildXrayLeastLoadBalancer(proxyTags: string[]): Record<string, unknown> {
  const fallbackTag = proxyTags[0] ?? "hy2";
  return {
    tag: "auto",
    selector: proxyTags,
    strategy: {
      type: "leastLoad",
      settings: {
        expected: 1,
        maxRTT: "6s",
        tolerance: 0.3,
        baselines: ["2s"],
        costs: [{ regexp: true, match: ".*", value: 1 }],
      },
    },
    fallbackTag,
  };
}

/** Legacy Hysteria2 Fast profile — permanently disabled. */
export function isFastRuProfileActive(_config: RelayPairConfig, _secrets: RelayPairSecrets): boolean {
  return false;
}

export function buildXhttpH3ShareLink(input: {
  uuid: string;
  host: string;
  encryption: string;
  sni: string;
  verified: boolean;
  pinnedCertSha256?: string;
  name: string;
  port?: number;
}): string {
  const q = new URLSearchParams({
    type: "xhttp",
    security: "tls",
    encryption: input.encryption,
    sni: input.sni,
    alpn: "h3",
    fp: "firefox",
    path: "/live/segments",
    mode: "auto",
  });
  if (input.pinnedCertSha256) {
    q.set("pcs", input.pinnedCertSha256);
  } else if (!input.verified) {
    q.set("allowInsecure", "1");
  }
  const port = input.port ?? XHTTP_H3_PORT;
  return `vless://${input.uuid}@${input.host}:${port}?${q.toString()}${shareLinkFragment(input.name)}`;
}

export function buildXrayXhttpH3Outbound(input: {
  tag: string;
  host: string;
  uuid: string;
  encryption: string;
  tlsSettings: Record<string, unknown>;
  port?: number;
}): Record<string, unknown> {
  const listenPort = input.port ?? XHTTP_H3_PORT;
  return {
    tag: input.tag,
    protocol: "vless",
    settings: {
      vnext: [
        {
          address: input.host,
          port: listenPort,
          users: [{ id: input.uuid, encryption: input.encryption }],
        },
      ],
    },
    streamSettings: {
      network: "xhttp",
      security: "tls",
      tlsSettings: {
        ...input.tlsSettings,
        fingerprint: "firefox",
      },
      xhttpSettings: {
        path: "/live/segments",
        mode: "auto",
      },
    },
  };
}

/** Single-profile auto-failover client templates (sing-box select+urltest + xray weighted leastLoad). */
export function buildRelaySubscriberArtifacts(
  config: RelayPairConfig,
  _secrets: RelayPairSecrets,
  input: RelaySubscriberBuildInput,
): RelaySubscriberArtifacts {
  const host = entryHost(config);
  const hy2Port = clientEntryPort(config, "hy2", HY2_PORT);
  const hy2bPort = clientEntryPort(config, "hy2b", HY2B_PORT);
  const tuicPort = clientEntryPort(config, "tuic", TUIC_PORT);
  const h3Port = clientEntryPort(config, "h3", XHTTP_H3_PORT);
  const visionPort = clientEntryPort(config, "vision", VISION_PORT);
  const xhttpSlitokPort = clientEntryPort(config, "yahoo_slitok", 42801);
  const obfs = _secrets.hy2ObfsPassword?.trim();
  if (!obfs) {
    throw new Error("subscriber build: missing hy2ObfsPassword in pair secrets");
  }
  const obfsB = _secrets.hy2ObfsPasswordB?.trim() || undefined;
  const vlessId = normalizeVlessUuid(input.token);
  const sidecarTls = resolveSidecarTls(config);
  const hy2Sni = sidecarTls.hy2Sni;
  const tuicSni = sidecarTls.tuicSni;
  const pinnedTls = resolveSidecarPinnedXrayTls(config, sidecarTls, hy2Sni, ["h3"]);
  const sidecarPin = needsSidecarCertPin(config) ? config.sidecarCertSha256?.trim() : undefined;
  const hy2InsecureQuery = sidecarTls.verified ? "" : "&insecure=1";
  const tuicInsecureQuery = sidecarTls.verified ? "" : "&allow_insecure=1";
  const hy2Pass = `${input.token}:${input.token}`;
  const hy2Auth = `${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}`;
  const vlessenc = _secrets.exitXrayVlessencEncryption?.trim() || undefined;
  const includeXhttpH3 = Boolean(vlessenc && !config.adoption && process.env.RELAY_E2E_LOCAL_XRAY !== "1" && config.relayE2eDockerMode !== true);

  const filter = input.profileKindFilter;
  const shareLines: string[] = [];
  if (obfsB && includeRelayProfileKind(filter, "hysteria2b")) {
    shareLines.push(
      `hysteria2://${hy2Auth}@${host}:${hy2bPort}/?obfs=salamander&obfs-password=${encodeURIComponent(obfsB)}&sni=${encodeURIComponent(hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2b"))}`,
    );
  }
  if (includeXhttpH3 && vlessenc && includeRelayProfileKind(filter, "xhttpH3")) {
    shareLines.push(
      buildXhttpH3ShareLink({
        uuid: vlessId,
        host,
        encryption: vlessenc,
        sni: hy2Sni,
        verified: sidecarTls.verified,
        pinnedCertSha256: sidecarPin,
        name: relayProfileName(config, input.displayName, "xhttpH3"),
        port: h3Port,
      }),
    );
  }
  if (includeRelayProfileKind(filter, "hysteria2")) {
    shareLines.push(
      `hysteria2://${hy2Auth}@${host}:${hy2Port}/?obfs=salamander&obfs-password=${encodeURIComponent(obfs)}&sni=${encodeURIComponent(hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2"))}`,
    );
  }
  if (includeRelayProfileKind(filter, "tuic")) {
    shareLines.push(
      `tuic://${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}@${host}:${tuicPort}/?sni=${encodeURIComponent(tuicSni)}&alpn=h3&congestion_control=bbr&udp_relay_mode=native${tuicInsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "tuic"))}`,
    );
  }
  if (includeRelayProfileKind(filter, "vision")) {
    shareLines.push(
      `vless://${vlessId}@${host}:${visionPort}?encryption=none&security=reality&type=tcp&flow=xtls-rprx-vision${shareLinkFragment(relayProfileName(config, input.displayName, "vision"))}`,
    );
  }
  const linksB64Lines = encodeSubTxtBody(shareLines.join("\n"));

  const xrayProxyOutbounds: Record<string, unknown>[] = [];
  if (obfsB && includeRelayProfileKind(filter, "hysteria2b") && pinnedTls.include) {
    xrayProxyOutbounds.push(
      buildXrayHy2Outbound({
        tag: "hy2-b",
        host,
        port: hy2bPort,
        auth: hy2Pass,
        obfsPassword: obfsB,
        tlsSettings: pinnedTls.tlsSettings,
      }),
    );
  }
  if (includeXhttpH3 && vlessenc && includeRelayProfileKind(filter, "xhttpH3") && pinnedTls.include) {
    xrayProxyOutbounds.push(
      buildXrayXhttpH3Outbound({
        tag: "xhttp-h3",
        host,
        uuid: vlessId,
        encryption: vlessenc,
        tlsSettings: pinnedTls.tlsSettings,
        port: h3Port,
      }),
    );
  }
  if (includeRelayProfileKind(filter, "hysteria2") && pinnedTls.include) {
    xrayProxyOutbounds.push(
      buildXrayHy2Outbound({
        tag: "hy2",
        host,
        port: hy2Port,
        auth: hy2Pass,
        obfsPassword: obfs,
        tlsSettings: pinnedTls.tlsSettings,
      }),
    );
  }
  if (includeRelayProfileKind(filter, "vision")) {
    xrayProxyOutbounds.push({
      tag: "vision",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: visionPort,
            users: [{ id: vlessId, encryption: "none", flow: "xtls-rprx-vision" }],
          },
        ],
      },
    });
  }
  const xrayProxyTags = xrayProxyOutbounds.map((o) => String(o.tag));

  const xray = {
    log: {},
    dns: { servers: [{ address: "1.1.1.1" }] },
    inbounds: [{ tag: "socks-in", port: 10808, listen: "127.0.0.1", protocol: "socks" }],
    outbounds: [...xrayProxyOutbounds, { tag: "direct", protocol: "freedom" }],
    routing: {
      balancers: [buildXrayLeastLoadBalancer(xrayProxyTags)],
      rules: [{ type: "field", network: "tcp,udp", balancerTag: "auto" }],
    },
    observatory: {
      subjectSelector: xrayProxyTags,
      probeUrl: "https://www.google.com/generate_204",
      probeInterval: "30s",
    },
  };

  const singboxProxyOutbounds: Record<string, unknown>[] = [];
  if (obfsB && includeRelayProfileKind(filter, "hysteria2b")) {
    singboxProxyOutbounds.push({
      type: "hysteria2",
      tag: "hy2-b",
      server: host,
      server_port: hy2bPort,
      password: hy2Pass,
      obfs: { type: "salamander", password: obfsB },
      tls: { enabled: true, server_name: hy2Sni, insecure: !sidecarTls.verified },
    });
  }
  if (includeRelayProfileKind(filter, "hysteria2")) {
    singboxProxyOutbounds.push({
      type: "hysteria2",
      tag: "hy2",
      server: host,
      server_port: hy2Port,
      password: hy2Pass,
      obfs: { type: "salamander", password: obfs },
      tls: { enabled: true, server_name: hy2Sni, insecure: !sidecarTls.verified },
    });
  }
  if (includeRelayProfileKind(filter, "tuic")) {
    singboxProxyOutbounds.push({
      type: "tuic",
      tag: "tuic",
      server: host,
      server_port: tuicPort,
      uuid: vlessId,
      password: input.token,
      congestion_control: "bbr",
      tls: { enabled: true, server_name: tuicSni, insecure: !sidecarTls.verified, alpn: ["h3"] },
    });
  }
  if (includeRelayProfileKind(filter, "vision")) {
    singboxProxyOutbounds.push({
      type: "vless",
      tag: "vision",
      server: host,
      server_port: visionPort,
      uuid: vlessId,
      flow: "xtls-rprx-vision",
    });
  }
  const singboxProxyTags = singboxProxyOutbounds.map((o) => String(o.tag));

  const singbox = {
    dns: { servers: [{ tag: "local", address: "1.1.1.1" }], rules: [] },
    outbounds: [
      {
        type: "selector",
        tag: "select",
        outbounds: ["auto", ...singboxProxyTags],
        default: "auto",
      },
      {
        type: "urltest",
        tag: "auto",
        outbounds: singboxProxyTags,
        url: "https://www.google.com/generate_204",
        interval: "3m",
        tolerance: 150,
        interrupt_exist_connections: false,
      },
      ...singboxProxyOutbounds,
      { type: "direct", tag: "direct" },
    ],
    route: { rules: [], final: "select" },
  };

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
    obfsPassword: obfs,
    vlessUuid: vlessId,
    includeHysteria2: includeRelayProfileKind(filter, "hysteria2"),
    includeTuic: includeRelayProfileKind(filter, "tuic"),
    includeVision: includeRelayProfileKind(filter, "vision"),
    includeTcpReality: includeRelayProfileKind(filter, "tcpReality"),
  });

  const patchedXray = patchXrayRuDirect(xray as Parameters<typeof patchXrayRuDirect>[0]);
  const patchedSing = patchSingboxRuDirect(singbox as Parameters<typeof patchSingboxRuDirect>[0]);
  const patchedClash = clash;

  const baseArtifacts: RelaySubscriberArtifacts = {
    linksB64Lines,
    xray: patchedXray as Record<string, unknown>,
    singbox: patchedSing as Record<string, unknown>,
    clash: patchedClash as Record<string, unknown>,
    amneziawgConfig: input.amneziawgConfig ?? null,
    bundle: buildUserSubscriptionBundle(
      {
        name: input.displayName,
        token: input.token,
        upload: input.trafficUpload ?? 0,
        download: input.trafficDownload ?? 0,
        total: input.trafficTotal ?? 0,
        expire: input.trafficExpire ?? 0,
        subTxtBody: linksB64Lines,
        xray: patchedXray,
        singbox: patchedSing,
        clash: patchedClash,
      },
      { entryRouting: input.entryRouting ?? null },
    ),
  };

  return applyCdnFallbackToSubscriberArtifacts(config, _secrets, input, baseArtifacts, filter);
}

export function subscriptionFormatBody(
  bundle: ReturnType<typeof buildUserSubscriptionBundle>,
  ua: string,
): { body: string; format: string } {
  const format = pickSubscriptionFormat(ua);
  const key =
    format === "json"
      ? "xray.json"
      : format === "singbox"
        ? "singbox.json"
        : format === "hiddify"
          ? "hiddify.json"
          : format === "clash"
          ? "clash.yaml"
          : "sub.txt";
  return { body: bundle[key as keyof typeof bundle] ?? bundle["sub.txt"], format };
}
