import { patchClashRuDirect } from "./routingPatch";
import type { RelayPairConfig } from "./types";

export type RelayProfileKind =
  | "hysteria2"
  | "hysteria2b"
  | "tuic"
  | "vision"
  | "xhttpH3"
  | "xhttpSelfsteal"
  | "xhttpReality"
  | "tcpReality"
  | "xhttp"
  | "cdn";

export const PROFILE_LABELS: Record<RelayProfileKind, string> = {
  hysteria2: "Hysteria2",
  hysteria2b: "Hysteria2 Backup",
  tuic: "TUIC",
  vision: "VLESS Vision",
  xhttpH3: "VLESS XHTTP H3",
  xhttpSelfsteal: "VLESS XHTTP Selfsteal",
  xhttpReality: "VLESS XHTTP REALITY",
  tcpReality: "VLESS TCP REALITY",
  xhttp: "VLESS XHTTP",
  cdn: "whitelist bypass",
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

export type RelayClashVisionReality = { publicKeyB64: string; shortId: string; sni: string; fingerprint?: string };

export type ResolvedSidecarTls = {
  verified: boolean;
  hy2Sni: string;
  tuicSni: string;
  certPath?: string;
  keyPath?: string;
  entryCertPath?: string;
  entryKeyPath?: string;
  /**
   * Legacy field: was true when entry Hysteria2 Fast (:24443) was enabled.
   * Always false — profile removed; kept for stored config deserialization.
   */
  fastRuEnabled: boolean;
};

/** Resolve effective Hysteria2/TUIC/XHTTP-H3 TLS mode and SNI from relay pair config. */
export function resolveSidecarTls(
  config: Pick<RelayPairConfig, "sidecarTls" | "exitAddresses">,
): ResolvedSidecarTls {
  const domain = config.sidecarTls?.domain?.trim() || undefined;
  const verified = config.sidecarTls?.verified === true && Boolean(domain);
  const certPath = config.sidecarTls?.certPath?.trim() || undefined;
  const keyPath = config.sidecarTls?.keyPath?.trim() || undefined;
  const entryCertPath = config.sidecarTls?.entryCertPath?.trim() || certPath;
  const entryKeyPath = config.sidecarTls?.entryKeyPath?.trim() || keyPath;
  return {
    verified,
    hy2Sni: domain ?? "relay",
    tuicSni: domain ?? config.exitAddresses.tlsName ?? "relay.test",
    certPath,
    keyPath,
    entryCertPath,
    entryKeyPath,
    fastRuEnabled: false,
  };
}

/** Mihomo/Clash Meta proxies for the relay entry plus select + url-test auto groups. */
export function buildRelayClashConfig(input: {
  config: RelayPairConfig;
  displayName: string;
  token: string;
  host: string;
  hy2bPort?: number;
  hy2bObfsPassword?: string;
  hy2Port: number;
  tuicPort: number;
  visionPort: number;
  tcpRealityPort?: number;
  obfsPassword: string;
  vlessUuid: string;
  /** Include the VLESS Vision proxy (default true). */
  includeVision?: boolean;
  includeHysteria2?: boolean;
  includeTuic?: boolean;
  includeTcpReality?: boolean;
  visionReality?: RelayClashVisionReality;
  tcpReality?: RelayClashVisionReality;
  /** Duplicate VLESS proxies on port 443 when sni443 is enabled. */
  sni443Port443Variants?: boolean;
  /** Reality servername on :443 clash proxies (direct proxies keep legacy SNIs). */
  sni443ClashServernames?: { vision?: string; tcpReality?: string };
}): Record<string, unknown> {
  const { config, displayName, token, host } = input;
  const sidecarTls = resolveSidecarTls(config);
  const skipCertVerify = !sidecarTls.verified;
  const proxies: Record<string, unknown>[] = [];

  if (input.hy2bPort && input.hy2bObfsPassword) {
    proxies.push({
      name: relayProfileName(config, displayName, "hysteria2b"),
      type: "hysteria2",
      server: host,
      port: input.hy2bPort,
      password: `${token}:${token}`,
      obfs: "salamander",
      "obfs-password": input.hy2bObfsPassword,
      sni: sidecarTls.hy2Sni,
      alpn: ["h3"],
      "skip-cert-verify": skipCertVerify,
    });
  }
  if (input.includeHysteria2 !== false) {
    proxies.push({
      name: relayProfileName(config, displayName, "hysteria2"),
      type: "hysteria2",
      server: host,
      port: input.hy2Port,
      password: `${token}:${token}`,
      obfs: "salamander",
      "obfs-password": input.obfsPassword,
      sni: sidecarTls.hy2Sni,
      alpn: ["h3"],
      "skip-cert-verify": skipCertVerify,
    });
  }
  if (input.includeTuic !== false) {
    proxies.push({
      name: relayProfileName(config, displayName, "tuic"),
      type: "tuic",
      server: host,
      port: input.tuicPort,
      uuid: input.vlessUuid,
      password: token,
      sni: sidecarTls.tuicSni,
      alpn: ["h3"],
      "congestion-controller": "bbr",
      "udp-relay-mode": "native",
      "skip-cert-verify": skipCertVerify,
    });
  }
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
      "client-fingerprint": input.visionReality?.fingerprint ?? "chrome",
    };
    if (input.visionReality) {
      vision.servername = input.visionReality.sni;
      vision["reality-opts"] = {
        "public-key": input.visionReality.publicKeyB64,
        "short-id": input.visionReality.shortId,
      };
    }
    if (input.sni443Port443Variants) {
      const sni443 = input.sni443ClashServernames?.vision;
      proxies.push({
        ...vision,
        name: `${vision.name as string} 443`,
        port: 443,
        ...(sni443 ? { servername: sni443 } : {}),
      });
    }
    proxies.push(vision);
  }
  if (input.includeTcpReality !== false && input.tcpRealityPort && input.tcpReality) {
    const tcpProxy = {
      name: relayProfileName(config, displayName, "tcpReality"),
      type: "vless",
      server: host,
      port: input.tcpRealityPort,
      uuid: input.vlessUuid,
      network: "tcp",
      udp: true,
      tls: true,
      servername: input.tcpReality.sni,
      "client-fingerprint": input.tcpReality.fingerprint ?? "chrome",
      "reality-opts": {
        "public-key": input.tcpReality.publicKeyB64,
        "short-id": input.tcpReality.shortId,
      },
    };
    if (input.sni443Port443Variants) {
      const sni443 = input.sni443ClashServernames?.tcpReality;
      proxies.push({
        ...tcpProxy,
        name: `${tcpProxy.name as string} 443`,
        port: 443,
        ...(sni443 ? { servername: sni443 } : {}),
      });
    }
    proxies.push(tcpProxy);
  }
  const proxyNames = proxies.map((p) => p.name as string);
  const clash = {
    dns: { enable: true, nameserver: ["1.1.1.1"] },
    rules: ["MATCH,select"],
    proxies,
    "proxy-groups": [
      {
        name: "select",
        type: "select",
        proxies: ["auto", ...proxyNames],
      },
      {
        name: "auto",
        type: "url-test",
        proxies: proxyNames,
        url: "http://www.gstatic.com/generate_204",
        interval: 300,
        tolerance: 150,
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

/** True when a stored clash doc has the legacy shape (duplicate type+port proxies, missing select group, or mismatched TLS). */
export function clashConfigLooksLegacy(
  raw: string | null,
  expectedSkipCertVerify = true,
  expectedMinProxies?: number,
): boolean {
  if (!raw?.trim()) return false;
  try {
    const doc = JSON.parse(raw) as {
      proxies?: { name?: string; type?: string; port?: number; "skip-cert-verify"?: boolean }[];
      "proxy-groups"?: { name?: string; type?: string; proxies?: string[] }[];
    };
    const proxies = doc.proxies ?? [];
    if (expectedMinProxies && proxies.length < expectedMinProxies) return true;
    const keys = new Set(proxies.map((p) => `${p.type}:${p.port}`));
    if (keys.size !== proxies.length) return true;
    if (proxies.some((p) => (p.type === "hysteria2" || p.type === "tuic") && p["skip-cert-verify"] !== expectedSkipCertVerify)) {
      return true;
    }
    const groups = doc["proxy-groups"] ?? [];
    const selectGroup = groups.find((g) => g.type === "select");
    const autoGroup = groups.find((g) => g.type === "url-test");
    if (!selectGroup || !autoGroup) return true;
    const autoProxies = autoGroup.proxies ?? [];
    return proxies.some((p) => !autoProxies.includes(p.name ?? ""));
  } catch {
    return true;
  }
}
