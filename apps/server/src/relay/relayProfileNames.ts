import { patchClashRuDirect } from "./routingPatch";
import type { RelayPairConfig } from "./types";

export type RelayProfileKind = "hysteria2" | "tuic" | "vision" | "xhttp" | "cdn";

const PROFILE_LABELS: Record<RelayProfileKind, string> = {
  hysteria2: "Hysteria2",
  tuic: "TUIC",
  vision: "VLESS Vision",
  xhttp: "VLESS XHTTP",
  cdn: "CDN",
};

/** Human-readable client profile name: "<profileNamePrefix|displayName> <Protocol>". */
export function relayProfileName(
  config: Pick<RelayPairConfig, "profileNamePrefix">,
  displayName: string,
  kind: RelayProfileKind,
): string {
  const prefix = config.profileNamePrefix?.trim() || displayName.trim();
  return prefix ? `${prefix} ${PROFILE_LABELS[kind]}` : PROFILE_LABELS[kind];
}

/** URL fragment (with leading #) for a share link. */
export function shareLinkFragment(name: string): string {
  return `#${encodeURIComponent(name)}`;
}

export type RelayClashVisionReality = { publicKeyB64: string; shortId: string; sni: string };

export type ResolvedSidecarTls = {
  verified: boolean;
  hy2Sni: string;
  tuicSni: string;
  certPath?: string;
  keyPath?: string;
};

/** Resolve effective Hysteria2/TUIC TLS mode and SNI from relay pair config. */
export function resolveSidecarTls(
  config: Pick<RelayPairConfig, "sidecarTls" | "exitAddresses">,
): ResolvedSidecarTls {
  const domain = config.sidecarTls?.domain?.trim() || undefined;
  const verified = config.sidecarTls?.verified === true && Boolean(domain);
  return {
    verified,
    hy2Sni: domain ?? "relay",
    tuicSni: domain ?? config.exitAddresses.tlsName ?? "relay.test",
    certPath: config.sidecarTls?.certPath?.trim() || undefined,
    keyPath: config.sidecarTls?.keyPath?.trim() || undefined,
  };
}

/** Mihomo/Clash Meta proxies for the relay entry (hy2, tuic, vless vision) plus url-test group. */
export function buildRelayClashConfig(input: {
  config: RelayPairConfig;
  displayName: string;
  token: string;
  host: string;
  hy2Port: number;
  tuicPort: number;
  visionPort: number;
  obfsPassword: string;
  vlessUuid: string;
  /** Include the VLESS Vision proxy (default true). */
  includeVision?: boolean;
  visionReality?: RelayClashVisionReality;
}): Record<string, unknown> {
  const { config, displayName, token, host } = input;
  const sidecarTls = resolveSidecarTls(config);
  const skipCertVerify = !sidecarTls.verified;
  const proxies: Record<string, unknown>[] = [
    {
      name: relayProfileName(config, displayName, "hysteria2"),
      type: "hysteria2",
      server: host,
      port: input.hy2Port,
      password: `${token}:${token}`,
      obfs: "salamander",
      "obfs-password": input.obfsPassword,
      sni: sidecarTls.hy2Sni,
      "skip-cert-verify": skipCertVerify,
    },
    {
      name: relayProfileName(config, displayName, "tuic"),
      type: "tuic",
      server: host,
      port: input.tuicPort,
      uuid: token,
      password: token,
      sni: sidecarTls.tuicSni,
      "congestion-controller": "bbr",
      "skip-cert-verify": skipCertVerify,
    },
  ];
  if (input.includeVision !== false) {
    const vision: Record<string, unknown> = {
      name: relayProfileName(config, displayName, "vision"),
      type: "vless",
      server: host,
      port: input.visionPort,
      uuid: input.vlessUuid,
      network: "tcp",
      udp: true,
      tls: true,
      flow: "xtls-rprx-vision",
      "client-fingerprint": "chrome",
    };
    if (input.visionReality) {
      vision.servername = input.visionReality.sni;
      vision["reality-opts"] = {
        "public-key": input.visionReality.publicKeyB64,
        "short-id": input.visionReality.shortId,
      };
    }
    proxies.push(vision);
  }
  const clash = {
    dns: { enable: true, nameserver: ["1.1.1.1"] },
    rules: ["MATCH,auto"],
    proxies,
    "proxy-groups": [
      {
        name: "auto",
        type: "url-test",
        proxies: proxies.map((p) => p.name as string),
        url: "http://www.gstatic.com/generate_204",
        interval: 300,
      },
    ],
  };
  return patchClashRuDirect(clash as Parameters<typeof patchClashRuDirect>[0]) as Record<string, unknown>;
}

/** True when stored share links predate per-profile naming (any link without a #fragment). */
export function shareLinksLackNames(links: string): boolean {
  const lines = links.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => !l.includes("#") || l.endsWith("#"));
}

/** True when a stored clash doc has the legacy shape (duplicate type+port proxies or group missing proxies). */
export function clashConfigLooksLegacy(raw: string | null, expectedSkipCertVerify = true): boolean {
  if (!raw?.trim()) return false;
  try {
    const doc = JSON.parse(raw) as {
      proxies?: { name?: string; type?: string; port?: number; "skip-cert-verify"?: boolean }[];
      "proxy-groups"?: { proxies?: string[] }[];
    };
    const proxies = doc.proxies ?? [];
    const keys = new Set(proxies.map((p) => `${p.type}:${p.port}`));
    if (keys.size !== proxies.length) return true;
    if (proxies.some((p) => (p.type === "hysteria2" || p.type === "tuic") && p["skip-cert-verify"] !== expectedSkipCertVerify)) {
      return true;
    }
    const group = doc["proxy-groups"]?.[0]?.proxies ?? [];
    return proxies.some((p) => !group.includes(p.name ?? ""));
  } catch {
    return true;
  }
}
