import type { DistributedProfileKind } from "./distributedProfileAggregate";
import {
  lineLooksAuthenticated,
  parseChainOutboundTag,
  resolveProfileKindFromInboundTag,
} from "./onChainProfileTags";

export type OnChainFailureAttribution =
  | { scope: "profile"; profileKind: DistributedProfileKind }
  | { scope: "chain_segment"; chainId: number; segmentIndex: number }
  | { scope: "chain_exit"; chainId: number }
  | { scope: "unknown" };

export type ParsedOnChainLine =
  | { kind: "routed_request"; atMs: number; attribution: OnChainFailureAttribution }
  | { kind: "on_chain_failure"; atMs: number; reason: string; attribution: OnChainFailureAttribution }
  | { kind: "ignored" };

const CLIENT_DISCONNECT_RE =
  /\b(?:EOF|context canceled|connection reset by peer|broken pipe|use of closed network connection|client disconnected)\b/i;

const SCANNER_RE =
  /\b(?:invalid user|authentication failed|bad header|unknown version|tls handshake error|first record does not look like a tls handshake|rejected proxy|failed to read client hello)\b/i;

const ON_CHAIN_FAILURE_RE =
  /\b(?:failed to dial|context deadline exceeded|i\/o timeout|no known endpoint|target blocked|blocked by a finalrule|blocked by|dns: lookup|lookup .* on .*: timeout|tunnel write|handshake failed|connection refused|network is unreachable)\b/i;

const XRAY_ACCEPTED_RE =
  /\baccepted\s+(?:tcp|udp|tcp:|udp:)/i;
const XRAY_BRACKET_ROUTE_RE = /\[([^\]]+?)\s*(?:->|>>)\s*([^\]]+?)\]/;
const XRAY_OUTBOUND_FAIL_RE =
  /(?:proxy\/\w+\/outbound\[([^\]]+)\]|outbound\[([^\]]+)\]).{0,120}?(?:failed to dial|context deadline exceeded)/i;
const SINGBOX_INBOUND_TAG_RE = /inbound\/[\w-]+\[([\w-]+)\]/i;
const SINGBOX_OUTBOUND_TAG_RE = /outbound\/[\w-]+\[([\w-]+)\]/i;

function parseLineTimestampMs(line: string): number {
  const iso = /^(\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/i.exec(line.trim());
  if (iso?.[1]) {
    const t = Date.parse(iso[1].replace(" ", "T"));
    if (!Number.isNaN(t)) return t;
  }
  return Date.now();
}

function extractBracketRoute(line: string): { inboundTag: string | null; outboundTag: string | null } {
  const m = XRAY_BRACKET_ROUTE_RE.exec(line);
  if (!m) return { inboundTag: null, outboundTag: null };
  return { inboundTag: m[1]?.trim() ?? null, outboundTag: m[2]?.trim() ?? null };
}

function classifyReason(line: string): string {
  const l = line.toLowerCase();
  if (l.includes("target blocked") || l.includes("finalrule")) return "routing_blocked";
  if (l.includes("failed to dial")) return "upstream_dial_failed";
  if (l.includes("context deadline exceeded")) return "dial_timeout";
  if (l.includes("no known endpoint")) return "tunnel_peer_missing";
  if (l.includes("dns") && l.includes("timeout")) return "dns_timeout";
  if (l.includes("i/o timeout")) return "io_timeout";
  if (l.includes("handshake failed")) return "handshake_failed";
  if (l.includes("connection refused")) return "connection_refused";
  return "on_chain_error";
}

function attributionFromTags(opts: {
  inboundTag: string | null;
  outboundTag: string | null;
  engine: "xray" | "singbox" | "hysteria";
  isExitHop?: boolean;
  defaultChainId?: number | null;
}): OnChainFailureAttribution {
  const { inboundTag, outboundTag, engine, isExitHop, defaultChainId } = opts;
  const profile = resolveProfileKindFromInboundTag(inboundTag, engine);
  if (profile) return { scope: "profile", profileKind: profile };

  if (outboundTag) {
    const chain = parseChainOutboundTag(outboundTag);
    if (chain) {
      return {
        scope: "chain_segment",
        chainId: chain.chainId,
        segmentIndex: chain.fromHopPosition,
      };
    }
    if (isExitHop && defaultChainId != null && /direct|freedom|block/i.test(outboundTag)) {
      return { scope: "chain_exit", chainId: defaultChainId };
    }
  }

  if (defaultChainId != null && isExitHop) {
    return { scope: "chain_exit", chainId: defaultChainId };
  }

  return { scope: "unknown" };
}

export type OnChainParseContext = {
  engine: "xray" | "singbox" | "hysteria";
  /** When parsing logs on a specific chain hop (3x-ui). */
  chainId?: number | null;
  hopPosition?: number | null;
  hopCount?: number | null;
  requireAuthentication?: boolean;
};

export function parseOnChainLogLine(line: string, ctx: OnChainParseContext): ParsedOnChainLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "ignored" };

  if (SCANNER_RE.test(trimmed) && !lineLooksAuthenticated(trimmed)) {
    return { kind: "ignored" };
  }
  if (CLIENT_DISCONNECT_RE.test(trimmed) && !ON_CHAIN_FAILURE_RE.test(trimmed)) {
    return { kind: "ignored" };
  }

  const requireAuth = ctx.requireAuthentication !== false;
  const authed = lineLooksAuthenticated(trimmed);
  if (requireAuth && !authed && !ON_CHAIN_FAILURE_RE.test(trimmed)) {
    return { kind: "ignored" };
  }

  const atMs = parseLineTimestampMs(trimmed);
  const isExitHop =
    ctx.hopCount != null &&
    ctx.hopPosition != null &&
    ctx.hopCount > 0 &&
    ctx.hopPosition === ctx.hopCount - 1;

  let inboundTag: string | null = null;
  let outboundTag: string | null = null;

  const obFail = XRAY_OUTBOUND_FAIL_RE.exec(trimmed);
  if (obFail) {
    outboundTag = obFail[1] ?? obFail[2] ?? outboundTag;
  }

  if (ctx.engine === "xray") {
    const route = extractBracketRoute(trimmed);
    inboundTag = route.inboundTag;
    outboundTag = route.outboundTag ?? outboundTag;
    if (obFail) {
      outboundTag = obFail[1] ?? obFail[2] ?? outboundTag;
    }
  } else if (ctx.engine === "singbox") {
    inboundTag = SINGBOX_INBOUND_TAG_RE.exec(trimmed)?.[1] ?? null;
    outboundTag = SINGBOX_OUTBOUND_TAG_RE.exec(trimmed)?.[1] ?? outboundTag;
  }

  const bracketRoute = extractBracketRoute(trimmed);
  if (!inboundTag && bracketRoute.inboundTag) inboundTag = bracketRoute.inboundTag;
  if (!outboundTag && bracketRoute.outboundTag) outboundTag = bracketRoute.outboundTag;

  if (ON_CHAIN_FAILURE_RE.test(trimmed)) {
    const reason = classifyReason(trimmed);
    const attribution = attributionFromTags({
      inboundTag,
      outboundTag,
      engine: ctx.engine,
      isExitHop,
      defaultChainId: ctx.chainId ?? null,
    });
    return { kind: "on_chain_failure", atMs, reason, attribution };
  }

  const looksRouted =
    XRAY_ACCEPTED_RE.test(trimmed) ||
    (ctx.engine === "singbox" && /\bconnection\b/i.test(trimmed) && authed);

  if (looksRouted) {
    const attribution = attributionFromTags({
      inboundTag,
      outboundTag,
      engine: ctx.engine,
      isExitHop,
      defaultChainId: ctx.chainId ?? null,
    });
    return { kind: "routed_request", atMs, attribution };
  }

  return { kind: "ignored" };
}

export type OnChainAggregateDelta = {
  profile: Map<DistributedProfileKind, { requests: number; failures: number; errors: Record<string, number> }>;
  chainSegment: Map<string, { requests: number; failures: number; errors: Record<string, number> }>;
};

export function newOnChainAggregateDelta(): OnChainAggregateDelta {
  return { profile: new Map(), chainSegment: new Map() };
}

function segmentKey(chainId: number, segmentIndex: number): string {
  return `${chainId}:${segmentIndex}`;
}

function bumpProfile(
  delta: OnChainAggregateDelta,
  kind: DistributedProfileKind,
  field: "requests" | "failures",
  reason?: string,
): void {
  const cur = delta.profile.get(kind) ?? { requests: 0, failures: 0, errors: {} };
  cur[field] += 1;
  if (reason && field === "failures") {
    cur.errors[reason] = (cur.errors[reason] ?? 0) + 1;
  }
  delta.profile.set(kind, cur);
}

function bumpSegment(
  delta: OnChainAggregateDelta,
  chainId: number,
  segmentIndex: number,
  field: "requests" | "failures",
  reason?: string,
): void {
  const key = segmentKey(chainId, segmentIndex);
  const cur = delta.chainSegment.get(key) ?? { requests: 0, failures: 0, errors: {} };
  cur[field] += 1;
  if (reason && field === "failures") {
    cur.errors[reason] = (cur.errors[reason] ?? 0) + 1;
  }
  delta.chainSegment.set(key, cur);
}

export function applyParsedOnChainLine(delta: OnChainAggregateDelta, parsed: ParsedOnChainLine): void {
  if (parsed.kind === "ignored") return;

  const attr = parsed.attribution;
  if (parsed.kind === "routed_request") {
    if (attr.scope === "profile") {
      bumpProfile(delta, attr.profileKind, "requests");
    } else if (attr.scope === "chain_segment") {
      bumpSegment(delta, attr.chainId, attr.segmentIndex, "requests");
    }
    return;
  }

  if (attr.scope === "profile") {
    bumpProfile(delta, attr.profileKind, "failures", parsed.reason);
    return;
  }
  if (attr.scope === "chain_segment") {
    bumpSegment(delta, attr.chainId, attr.segmentIndex, "failures", parsed.reason);
  }
}

export function parseOnChainLogBatch(
  text: string,
  ctx: OnChainParseContext,
  opts?: { chainExitSegmentIndex?: number },
): OnChainAggregateDelta {
  const delta = newOnChainAggregateDelta();
  const exitSeg = opts?.chainExitSegmentIndex;
  for (const line of text.split("\n")) {
    const parsed = parseOnChainLogLine(line, ctx);
    if (parsed.kind === "on_chain_failure" && parsed.attribution.scope === "chain_exit" && exitSeg != null) {
      parsed.attribution = {
        scope: "chain_segment",
        chainId: parsed.attribution.chainId,
        segmentIndex: exitSeg,
      };
    }
    if (parsed.kind === "routed_request" && parsed.attribution.scope === "chain_exit" && exitSeg != null) {
      parsed.attribution = {
        scope: "chain_segment",
        chainId: parsed.attribution.chainId,
        segmentIndex: exitSeg,
      };
    }
    applyParsedOnChainLine(delta, parsed);
  }
  return delta;
}