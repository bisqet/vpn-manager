import { ensureVisionRealityMaterial, generateRelayPairSecrets } from "../keys";
import { withDefaultRelayConfig } from "../defaults";
import { buildRelaySubscriberArtifacts } from "../relayExitSubscriptionBuild";
import { enrichRelaySubscriberArtifacts } from "../relaySubscriberRealityEnrich";
import { relayPairConfigSchema, type RelayPairConfig } from "../types";
import {
  resolveSni443PurposeSnis,
  sni443PurposeForSubscriberProfile,
  streamUpstreamNameForPurpose,
  type Sni443SubscriberProfilePurpose,
} from "./sni443PurposeSnis";
import type { Sni443TcpProtocol } from "./constants";
import { PROFILE_LABELS, type RelayProfileKind } from "../relayProfileNames";

const TOKEN = "11111111-2222-4333-8444-555555555555";

function profileKindFromLinkName(name: string): RelayProfileKind | null {
  const trimmed = name.replace(/ 443$/, "").trim();
  for (const [kind, label] of Object.entries(PROFILE_LABELS) as [RelayProfileKind, string][]) {
    if (trimmed.endsWith(label)) return kind;
  }
  return null;
}

function vlessQuery(link: string, key: string): string | null {
  const q = link.split("?")[1]?.split("#")[0];
  if (!q) return null;
  return new URLSearchParams(q).get(key);
}

function linkDisplayName(link: string): string {
  const hash = link.split("#")[1];
  return hash ? decodeURIComponent(hash) : "";
}

const PROFILE_TO_SNI443: Partial<Record<RelayProfileKind, Sni443SubscriberProfilePurpose>> = {
  vision: "vision",
  tcpReality: "tcpReality",
  xhttpReality: "xhttpReality",
  xhttpSelfsteal: "xhttpSelfsteal",
  xhttp: "vision",
};

/** Enriched subscription links for docker stream-front handshake probes (no DB). */
export async function buildSni443SubscriptionProbe(pairId: number): Promise<{
  purposeSnis: Record<Sni443TcpProtocol, string>;
  port443: { sni: string; upstreamName: string; purpose: Sni443TcpProtocol }[];
  highPort: { sni: string; port: number; purpose: Sni443TcpProtocol }[];
}> {
  const snis = {
    vision: "probe-vision-sni443.example.test",
    yahoo: "probe-tcp-sni443.example.test",
    xreality: "probe-xreality-sni443.example.test",
    selfsteal: "probe-selfsteal-sni443.example.test",
  } as const;
  const base = withDefaultRelayConfig({
    name: "lab",
    entryAddresses: { ipv4: "203.0.113.10" },
    exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.sslip.test" },
  });
  const config = relayPairConfigSchema.parse({
    ...base,
    sni443: { enabled: true, allocated: { ...snis } },
  });
  let secrets = await generateRelayPairSecrets();
  secrets = await ensureVisionRealityMaterial(secrets);
  const input = { displayName: "probe-user", token: TOKEN };
  const built = buildRelaySubscriberArtifacts(config, secrets, input);
  const enriched = enrichRelaySubscriberArtifacts(config, secrets, input, built);
  const lines = Buffer.from(enriched.linksB64Lines, "base64")
    .toString("utf8")
    .split("\n")
    .filter((l) => l.startsWith("vless://"));

  const purposeSnis = resolveSni443PurposeSnis(config);
  const port443: { sni: string; upstreamName: string; purpose: Sni443TcpProtocol }[] = [];
  const highPort: { sni: string; port: number; purpose: Sni443TcpProtocol }[] = [];

  for (const link of lines) {
    const name = linkDisplayName(link);
    const kind = profileKindFromLinkName(name);
    const profile = kind ? PROFILE_TO_SNI443[kind] : undefined;
    if (!profile) continue;
    const purpose = sni443PurposeForSubscriberProfile(profile);
    const sni = vlessQuery(link, "sni");
    const portMatch = /^vless:\/\/[^@]+@[^:]+:(\d+)\?/.exec(link);
    const port = portMatch ? Number(portMatch[1]) : 0;
    if (port === 443 && sni) {
      port443.push({
        sni,
        upstreamName: streamUpstreamNameForPurpose(pairId, purpose),
        purpose,
      });
    } else if (port !== 443 && sni) {
      highPort.push({ sni, port, purpose });
    }
  }

  return { purposeSnis, port443, highPort };
}
