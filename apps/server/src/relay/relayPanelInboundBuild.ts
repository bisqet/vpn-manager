import {
  buildVlessRealityInboundBody,
  type VlessRealityInboundInput,
} from "../xui/buildVlessRealityInboundBody";
import {
  DEFAULT_TCP_REALITY_SNI,
  DEFAULT_VISION_REALITY_SNI,
  DEFAULT_XHTTP_REALITY_SNI,
} from "./relaySidecarAuth";

const VISION_FLOW = "xtls-rprx-vision";
const YAHOO_HOST = "yahoo.com";

export type PanelInboundClient = {
  id: string;
  email: string;
  flow?: string;
  subId: string;
  enable: boolean;
};

export type PanelRealityMaterial = {
  privateKeyB64: string;
  publicKeyB64: string;
  shortIds: string[];
};

function clientsToSettings(
  clients: PanelInboundClient[],
  network: "tcp" | "xhttp",
): string {
  const settingsObj = {
    clients: clients.map((c) => {
      const row: Record<string, unknown> = {
      id: c.id,
      email: c.email,
      limitIp: 0,
      totalGB: 0,
      expiryTime: 0,
      enable: c.enable,
      tgId: 0,
      subId: c.subId,
      comment: "",
      reset: 0,
      };
      if (network !== "xhttp") {
        row.flow = c.flow ?? VISION_FLOW;
      }
      return row;
    }),
    decryption: "none",
    encryption: "none",
    testseed: [900, 500, 900, 256],
  };
  return JSON.stringify(settingsObj);
}

function realityStream(input: {
  material: PanelRealityMaterial;
  destHost: string;
  network: "tcp" | "xhttp";
  serverNames: string[];
}): string {
  const target = `${input.destHost}:443`;
  const stream: Record<string, unknown> = {
    network: input.network === "xhttp" ? "xhttp" : "tcp",
    security: "reality",
    externalProxy: [],
    realitySettings: {
      show: false,
      xver: 0,
      target,
      serverNames: input.serverNames,
      privateKey: input.material.privateKeyB64,
      minClientVer: "",
      maxClientVer: "",
      maxTimediff: 0,
      shortIds: input.material.shortIds,
      mldsa65Seed: "",
      settings: {
        publicKey: input.material.publicKeyB64,
        fingerprint: "chrome",
        serverName: "",
        spiderX: "/",
        mldsa65Verify: "",
      },
    },
  };
  if (input.network === "tcp") {
    stream.tcpSettings = { acceptProxyProtocol: false, header: { type: "none" } };
  }
  if (input.network === "xhttp") {
    stream.xhttpSettings = {
      path: "/",
      host: input.sniHost,
      mode: "auto",
    };
  }
  return JSON.stringify(stream);
}

const SNIFFING = JSON.stringify({
  enabled: true,
  destOverride: ["http", "tls", "quic", "fakedns"],
  metadataOnly: false,
  routeOnly: false,
});

export function panelInboundLegacyRealityHosts(
  kind: import("./relayPanelInboundCatalog").PanelInboundKind,
  tlsName: string,
): { destHost: string; sniHost: string } {
  let destHost = YAHOO_HOST;
  let sniHost = YAHOO_HOST;
  switch (kind) {
    case "vision-reality-tcp":
    case "xreality-reality-tcp":
      break;
    case "yahoo-reality-tcp":
      destHost = DEFAULT_TCP_REALITY_SNI;
      sniHost = DEFAULT_TCP_REALITY_SNI;
      break;
    case "yahoo-reality-h3":
      destHost = YAHOO_HOST;
      sniHost = YAHOO_HOST;
      break;
    case "selfsteal-reality-tcp":
      destHost = tlsName;
      sniHost = tlsName;
      break;
    case "vision-reality-xhttp":
    case "xhttp-tls":
      break;
    default: {
      const _exhaustive: never = kind;
      throw new Error(`unknown inbound kind: ${_exhaustive}`);
    }
  }
  return { destHost, sniHost };
}

export function buildRelayPanelInboundBody(input: {
  tag: string;
  port: number;
  remark: string;
  kind: import("./relayPanelInboundCatalog").PanelInboundKind;
  tlsName: string;
  material: PanelRealityMaterial;
  clients: PanelInboundClient[];
  /** When sni443 is enabled, allocated :443 SNI unioned into serverNames (dest stays legacy). */
  realityExtraSni?: string;
}): Record<string, unknown> {
  const clients = input.clients.length > 0 ? input.clients : [];
  const baseClient: PanelInboundClient = {
    id: crypto.randomUUID(),
    email: `vpnmgr-bootstrap@${input.tag}.local`,
    flow: VISION_FLOW,
    subId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
    enable: false,
  };
  const clientList = clients.length > 0 ? clients : [baseClient];

  const legacyHosts = panelInboundLegacyRealityHosts(input.kind, input.tlsName);
  let destHost = legacyHosts.destHost;
  let sniHost = legacyHosts.sniHost;
  let network: "tcp" | "xhttp" = "tcp";
  switch (input.kind) {
    case "yahoo-reality-h3":
      network = "xhttp";
      break;
    case "vision-reality-xhttp":
    case "xhttp-tls":
      network = "xhttp";
      break;
    case "vision-reality-tcp":
    case "xreality-reality-tcp":
    case "yahoo-reality-tcp":
    case "selfsteal-reality-tcp":
      break;
    default: {
      const _exhaustive: never = input.kind;
      throw new Error(`unknown inbound kind: ${_exhaustive}`);
    }
  }

  const serverNames =
    input.kind === "xhttp-tls"
      ? [sniHost]
      : (() => {
          const extra = input.realityExtraSni?.trim();
          if (extra && extra !== sniHost) return [sniHost, extra];
          return [sniHost];
        })();

  return {
    remark: input.remark,
    listen: "",
    port: input.port,
    protocol: "vless",
    enable: true,
    tag: input.tag,
    total: 0,
    expiryTime: 0,
    trafficReset: "never",
    settings: clientsToSettings(clientList, network),
    streamSettings:
      input.kind === "xhttp-tls"
        ? JSON.stringify({
            network: "xhttp",
            security: "tls",
            externalProxy: [],
            xhttpSettings: { path: "/", host: sniHost, mode: "auto" },
          })
        : realityStream({ material: input.material, destHost, network, serverNames }),
    sniffing: SNIFFING,
  };
}

export function panelRealityFromBootstrap(material: {
  realityPrivateKeyB64: string;
  realityPublicKeyB64: string;
  shortId: string;
}): PanelRealityMaterial {
  return {
    privateKeyB64: material.realityPrivateKeyB64,
    publicKeyB64: material.realityPublicKeyB64,
    shortIds: [material.shortId],
  };
}

/** Legacy helper wrapping the shared vision TCP reality builder. */
export function buildVisionTcpRealityBody(
  params: VlessRealityInboundInput & { tag: string },
): Record<string, unknown> {
  const body = buildVlessRealityInboundBody(params);
  return { ...body, tag: params.tag };
}