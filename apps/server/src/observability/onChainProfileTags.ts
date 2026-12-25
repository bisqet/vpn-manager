import type { DistributedProfileKind } from "./distributedProfileAggregate";

export const XRAY_INBOUND_TAG_TO_PROFILE: Record<string, DistributedProfileKind> = {
  "xhttp-h3-in": "xhttpH3",
  "xhttp-selfsteal-in": "xhttpSelfsteal",
  "xhttp-reality-in": "xhttpReality",
};

export const SINGBOX_INBOUND_TAG_TO_PROFILE: Record<string, DistributedProfileKind> = {
  "tuic-in": "tuic",
  "vless-vision-in": "vision",
  "tcp-reality-in": "tcpReality",
  "hy2-fast-in": "fast",
  "hy2-in": "hysteria2",
  "hy2b-in": "hysteria2b",
};

const CHAIN_OUTBOUND_TAG_RE = /^vpnmgr-chain-(\d+)-[\w-]+-out-(\d+)$/;

export function parseChainOutboundTag(tag: string): { chainId: number; fromHopPosition: number } | null {
  const m = CHAIN_OUTBOUND_TAG_RE.exec(tag.trim());
  if (!m) return null;
  const chainId = Number(m[1]);
  const fromHopPosition = Number(m[2]);
  if (!Number.isFinite(chainId) || !Number.isFinite(fromHopPosition)) return null;
  return { chainId, fromHopPosition };
}

export function resolveProfileKindFromInboundTag(
  inboundTag: string | null,
  engine: "xray" | "singbox" | "hysteria",
): DistributedProfileKind | null {
  if (!inboundTag) return null;
  const tag = inboundTag.trim();
  if (engine === "xray") return XRAY_INBOUND_TAG_TO_PROFILE[tag] ?? null;
  if (engine === "singbox") return SINGBOX_INBOUND_TAG_TO_PROFILE[tag] ?? null;
  if (engine === "hysteria") {
    if (tag.includes("hy2b")) return "hysteria2b";
    if (tag.includes("hy2") || tag.includes("hysteria")) return "hysteria2";
  }
  return null;
}

/** Authenticated relay / chain client markers (profile-level aggregates only). */
export function lineLooksAuthenticated(line: string): boolean {
  const l = line.toLowerCase();
  if (l.includes("email: vpnmgr-")) return true;
  if (l.includes("@chain-")) return true;
  if (/\buser\s+[a-z0-9_-]{8,}\b/i.test(line) && !l.includes("invalid user")) return true;
  if (/\b(?:tuic-in|vless-vision-in|tcp-reality-in|xhttp-|hy2)/i.test(line)) return true;
  return false;
}