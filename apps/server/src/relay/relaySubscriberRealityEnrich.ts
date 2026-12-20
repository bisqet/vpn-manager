import { normalizeVlessUuid } from "./relayPanelClientMerge";
import type { RelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { buildUserSubscriptionBundle, encodeSubTxtBody } from "./subscriptionBuild";
import { applyCdnFallbackToSubscriberArtifacts } from "./cdnFallback/subscription";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { buildRelayClashConfig, relayProfileName, resolveSidecarTls, shareLinkFragment } from "./relayProfileNames";

export const E2E_STUB_RU_DOMAIN = "stub-ru.e2e";
export const E2E_STUB_FOREIGN_DOMAIN = "stub-foreign.e2e";

function vlessRealityLink(
  input: {
    uuid: string;
    host: string;
    port: number;
    publicKeyB64: string;
    shortId: string;
    sni: string;
    network: "tcp" | "xhttp";
    name: string;
  },
): string {
  const q = new URLSearchParams({
    encryption: "none",
    security: "reality",
    type: input.network,
    pbk: input.publicKeyB64,
    sid: input.shortId,
    sni: input.sni,
    fp: "chrome",
  });
  if (input.network === "tcp") {
    q.set("flow", "xtls-rprx-vision");
  }
  if (input.network === "xhttp") {
    q.set("path", "/");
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

/** Fill reality client params on share links + outbounds when panel materials exist. */
export function enrichRelaySubscriberArtifacts(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
  input: { displayName: string; token: string },
  built: RelaySubscriberArtifacts,
): RelaySubscriberArtifacts {
  const host = config.entryAddresses.ipv4;
  const materials = secrets.panelRealityByTag;
  if (!materials) return built;

  const vision = materials["relay-vision"];
  const xhttp = materials["relay-xhttp"] ?? materials["relay-yahoo_slitok"];
  const uuid = normalizeVlessUuid(input.token);
  const lines: string[] = [];
  const sni = "yahoo.com";

  if (vision) {
    lines.push(
      vlessRealityLink({
        uuid,
        host,
        port: 9443,
        publicKeyB64: vision.publicKeyB64,
        shortId: vision.shortIds[0] ?? "",
        sni,
        network: "tcp",
        name: relayProfileName(config, input.displayName, "vision"),
      }),
    );
  }
  if (xhttp) {
    lines.push(
      vlessRealityLink({
        uuid,
        host,
        port: 42801,
        publicKeyB64: xhttp.publicKeyB64,
        shortId: xhttp.shortIds[0] ?? "",
        sni,
        network: "xhttp",
        name: relayProfileName(config, input.displayName, "xhttp"),
      }),
    );
  }

  const hy2Port = 25443;
  const tuicPort = 15831;
  const obfs = secrets.hy2ObfsPassword?.trim();
  if (!obfs) {
    throw new Error("subscriber enrich: missing hy2ObfsPassword in pair secrets");
  }
  const sidecarTls = resolveSidecarTls(config);
  const hy2InsecureQuery = sidecarTls.verified ? "" : "&insecure=1";
  const tuicInsecureQuery = sidecarTls.verified ? "" : "&allow_insecure=1";
  const hy2Auth = `${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}`;
  lines.push(
    `hysteria2://${hy2Auth}@${host}:${hy2Port}/?obfs=salamander&obfs-password=${encodeURIComponent(obfs)}&sni=${encodeURIComponent(sidecarTls.hy2Sni)}${hy2InsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "hysteria2"))}`,
    `tuic://${encodeURIComponent(input.token)}:${encodeURIComponent(input.token)}@${host}:${tuicPort}/?sni=${encodeURIComponent(sidecarTls.tuicSni)}&congestion_control=bbr${tuicInsecureQuery}${shareLinkFragment(relayProfileName(config, input.displayName, "tuic"))}`,
  );

  const linksB64Lines = encodeSubTxtBody(lines.join("\n"));
  const clash = buildRelayClashConfig({
    config,
    displayName: input.displayName,
    token: input.token,
    host,
    hy2Port,
    tuicPort,
    visionPort: 9443,
    obfsPassword: obfs,
    vlessUuid: uuid,
    includeVision: Boolean(vision),
    visionReality: vision
      ? { publicKeyB64: vision.publicKeyB64, shortId: vision.shortIds[0] ?? "", sni }
      : undefined,
  });

  const xray = structuredClone(built.xray) as Record<string, unknown>;
  const singbox = structuredClone(built.singbox) as Record<string, unknown>;

  const outbounds = xray.outbounds as Record<string, unknown>[] | undefined;
  if (vision) {
    const visionOb = outbounds?.find((o) => o.tag === "vision");
    if (visionOb) {
      visionOb.streamSettings = {
        network: "tcp",
        security: "reality",
        realitySettings: {
          serverName: sni,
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
        server_name: sni,
        utls: { enabled: true, fingerprint: "chrome" },
        reality: {
          enabled: true,
          public_key: vision.publicKeyB64,
          short_id: vision.shortIds[0] ?? "",
        },
      };
    }
  }
  if (xhttp && outbounds && !outbounds.some((o) => o.tag === "xhttp")) {
    outbounds.push({
      tag: "xhttp",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: host,
            port: 42801,
            users: [{ id: uuid, encryption: "none" }],
          },
        ],
      },
      streamSettings: {
        network: "xhttp",
        security: "reality",
        realitySettings: {
          serverName: sni,
          fingerprint: "chrome",
          publicKey: xhttp.publicKeyB64,
          shortId: xhttp.shortIds[0] ?? "",
        },
        xhttpSettings: { path: "/", host: sni, mode: "auto" },
      },
    });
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
  return applyCdnFallbackToSubscriberArtifacts(config, secrets, input, enriched);
}