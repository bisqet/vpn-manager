import {
  buildVlessRealityInboundBody,
  type VlessRealityInboundInput,
} from "../xui/buildVlessRealityInboundBody";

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

function clientsToSettings(clients: PanelInboundClient[]): string {
  const settingsObj = {
    clients: clients.map((c) => ({
      id: c.id,
      flow: c.flow ?? VISION_FLOW,
      email: c.email,
      limitIp: 0,
      totalGB: 0,
      expiryTime: 0,
      enable: c.enable,
      tgId: 0,
      subId: c.subId,
      comment: "",
      reset: 0,
    })),
    decryption: "none",
    encryption: "none",
    testseed: [900, 500, 900, 256],
  };
  return JSON.stringify(settingsObj);
}

function realityStream(input: {
  material: PanelRealityMaterial;
  destHost: string;
  network: "tcp" | "xhttp" | "h3";
  sniHost: string;
}): string {
  const target = `${input.destHost}:443`;
  const stream: Record<string, unknown> = {
    network: input.network === "h3" ? "h3" : input.network === "xhttp" ? "xhttp" : "tcp",
    security: "reality",
    externalProxy: [],
    realitySettings: {
      show: false,
      xver: 0,
      target,
      serverNames: [input.sniHost],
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
  if (input.network === "h3") {
    stream.h3Settings = {};
  }
  return JSON.stringify(stream);
}

const SNIFFING = JSON.stringify({
  enabled: true,
  destOverride: ["http", "tls", "quic", "fakedns"],
  metadataOnly: false,
  routeOnly: false,
});

export function buildRelayPanelInboundBody(input: {
  tag: string;
  port: number;
  remark: string;
  kind: import("./relayPanelInboundCatalog").PanelInboundKind;
  tlsName: string;
  material: PanelRealityMaterial;
  clients: PanelInboundClient[];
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

  let destHost = YAHOO_HOST;
  let sniHost = YAHOO_HOST;
  let network: "tcp" | "xhttp" | "h3" = "tcp";
  switch (input.kind) {
    case "vision-reality-tcp":
    case "xreality-reality-tcp":
      break;
    case "yahoo-reality-tcp":
      destHost = YAHOO_HOST;
      sniHost = YAHOO_HOST;
      break;
    case "yahoo-reality-h3":
      destHost = YAHOO_HOST;
      sniHost = YAHOO_HOST;
      network = "h3";
      break;
    case "selfsteal-reality-tcp":
      destHost = input.tlsName;
      sniHost = input.tlsName;
      break;
    case "vision-reality-xhttp":
      network = "xhttp";
      break;
    default: {
      const _exhaustive: never = input.kind;
      throw new Error(`unknown inbound kind: ${_exhaustive}`);
    }
  }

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
    settings: clientsToSettings(clientList),
    streamSettings: realityStream({ material: input.material, destHost, network, sniHost }),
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