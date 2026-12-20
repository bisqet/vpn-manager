import { normalizeVlessUuid } from "./relayPanelClientMerge";
import { pickSubscriptionFormat } from "./subscriptionUa";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "./subscriptionBuild";
import { patchSingboxRuDirect, patchXrayRuDirect } from "./routingPatch";
import { applyCdnFallbackToSubscriberArtifacts } from "./cdnFallback/subscription";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { buildRelayClashConfig, relayProfileName, resolveSidecarTls, shareLinkFragment } from "./relayProfileNames";

export type RelaySubscriberBuildInput = {
  displayName: string;
  token: string;
  trafficUpload?: number;
  trafficDownload?: number;
  trafficTotal?: number;
  trafficExpire?: number;
  /** Pre-built AWG client config text; served as separate file only. */
  amneziawgConfig?: string;
};

export type RelaySubscriberArtifacts = {
  linksB64Lines: string;
  xray: Record<string, unknown>;
  singbox: Record<string, unknown>;
  clash: Record<string, unknown>;
  amneziawgConfig: string | null;
  bundle: ReturnType<typeof buildUserSubscriptionBundle>;
};

function entryHost(config: RelayPairConfig): string {
  return config.entryAddresses.ipv4;
}

/** Single-profile auto-failover client templates (sing-box urltest + xray balancer). */
export function buildRelaySubscriberArtifacts(
  config: RelayPairConfig,
  _secrets: RelayPairSecrets,
  input: RelaySubscriberBuildInput,
): RelaySubscriberArtifacts {
  const host = entryHost(config);
  const hy2Port = 25443;
  const tuicPort = 15831;
  const visionPort = 9443;

  const obfs = _secrets.hy2ObfsPassword?.trim();
  if (!obfs) {
    throw new Error("subscriber build: missing hy2ObfsPassword in pair secrets");
  }
  const vlessId = normalizeVlessUuid(input.token);
  const sidecarTls = resolveSidecarTls(config);
  const hy2Sni = sidecarTls.hy2Sni;
  const tuicSni = sidecarTls.tuicSni;
  const hy2InsecureQuery = sidecarTls.verified ? "" : "&insecure=1";
  const tuicInsecureQuery = sidecarTls.verified ? "" : "&allow_insecure=1";
  const hy2Pass = `${input.token}:${input.token}`;
  const hy2Auth = `${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}`;
  const shareLines = [
    `hysteria2://${hy2Auth}@${host}:${hy2Port}/?obfs=salamander&obfs-password=${encodeURIComponent(obfs)}&sni=${encodeURIComponent(hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2"))}`,
    `tuic://${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}@${host}:${tuicPort}/?sni=${encodeURIComponent(tuicSni)}&congestion_control=bbr${tuicInsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "tuic"))}`,
    `vless://${vlessId}@${host}:${visionPort}?encryption=none&security=reality&type=tcp&flow=xtls-rprx-vision${shareLinkFragment(relayProfileName(config, input.displayName, "vision"))}`,
  ];
  const linksB64Lines = encodeSubTxtBody(shareLines.join("\n"));

  const xray = {
    log: {},
    dns: { servers: [{ address: "1.1.1.1" }] },
    inbounds: [{ tag: "socks-in", port: 10808, listen: "127.0.0.1", protocol: "socks" }],
    outbounds: [
      { tag: "hy2", protocol: "hysteria2", settings: { servers: [{ address: host, port: hy2Port }] } },
      { tag: "tuic", protocol: "tuic", settings: { servers: [{ address: host, port: tuicPort }] } },
      {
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
      },
      { tag: "direct", protocol: "freedom" },
    ],
    routing: {
      balancers: [{ tag: "auto", selector: ["hy2", "tuic", "vision"], strategy: { type: "leastPing" } }],
      rules: [{ type: "field", network: "tcp,udp", balancerTag: "auto" }],
    },
    observatory: {
      subjectSelector: ["hy2", "tuic", "vision"],
      probeUrl: "https://www.google.com/generate_204",
      probeInterval: "30s",
    },
  };

  const singbox = {
    dns: { servers: [{ tag: "local", address: "1.1.1.1" }], rules: [] },
    outbounds: [
      {
        type: "hysteria2",
        tag: "hy2",
        server: host,
        server_port: hy2Port,
        password: hy2Pass,
        obfs: { type: "salamander", password: obfs },
        tls: { enabled: true, server_name: hy2Sni, insecure: !sidecarTls.verified },
      },
      {
        type: "tuic",
        tag: "tuic",
        server: host,
        server_port: tuicPort,
        uuid: vlessId,
        password: input.token,
        congestion_control: "bbr",
        tls: { enabled: true, server_name: tuicSni, insecure: !sidecarTls.verified },
      },
      {
        type: "vless",
        tag: "vision",
        server: host,
        server_port: visionPort,
        uuid: vlessId,
        flow: "xtls-rprx-vision",
      },
      { type: "direct", tag: "direct" },
      {
        type: "urltest",
        tag: "auto",
        outbounds: ["hy2", "tuic", "vision"],
        url: "https://www.google.com/generate_204",
        interval: "3m",
        tolerance: 150,
        interrupt_exist_connections: false,
      },
    ],
    route: { rules: [], final: "auto" },
  };

  const clash = buildRelayClashConfig({
    config,
    displayName: input.displayName,
    token: input.token,
    host,
    hy2Port,
    tuicPort,
    visionPort,
    obfsPassword: obfs,
    vlessUuid: vlessId,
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
    bundle: buildUserSubscriptionBundle({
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
    }),
  };

  return applyCdnFallbackToSubscriberArtifacts(config, _secrets, input, baseArtifacts);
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
        : format === "clash"
          ? "clash.yaml"
          : "sub.txt";
  return { body: bundle[key as keyof typeof bundle] ?? bundle["sub.txt"], format };
}