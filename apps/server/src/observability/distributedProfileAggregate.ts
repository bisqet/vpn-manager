import { activeCdnFallback } from "../relay/cdnFallback/schema";
import { isFastRuProfileActive } from "../relay/relayExitSubscriptionBuild";
import type { RelayProfileKind } from "../relay/relayProfileNames";
import {
  parseHy2TrafficJson,
  parseSingboxClashConnections,
  parseV2rayStatsGrpcBase64,
  parseXrayStatsQueryOutput,
  resolveSubscriberToken,
  type TrafficDelta,
} from "../relay/relayTrafficCollector";
import { shouldRenderExitXraySidecar, shouldRenderVisionSidecar } from "../relay/relaySidecarAuth";
import type { RelayPairConfig, RelayPairSecrets } from "../relay/types";
import {
  listXrayInboundTagsFromStatsOutput,
  parseXrayInboundStatsQueryOutput,
  sumUserTrafficTotals,
} from "./xrayInboundStats";

export const DISTRIBUTED_PROFILE_KINDS = [
  "fast",
  "hysteria2b",
  "hysteria2",
  "tuic",
  "xhttpH3",
  "xhttpSelfsteal",
  "xhttpReality",
  "vision",
  "tcpReality",
  "cdn",
] as const satisfies readonly RelayProfileKind[];

export type DistributedProfileKind = (typeof DISTRIBUTED_PROFILE_KINDS)[number];

export type DistributedProfileTrafficSample = Map<DistributedProfileKind, TrafficDelta>;

export type DistributedProfileProbeResult = {
  kind: DistributedProfileKind;
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
};

const XRAY_INBOUND_TO_KIND: Record<string, DistributedProfileKind> = {
  "xhttp-h3-in": "xhttpH3",
  "xhttp-selfsteal-in": "xhttpSelfsteal",
  "xhttp-reality-in": "xhttpReality",
};

const SINGBOX_INBOUND_TO_KIND: Record<string, DistributedProfileKind> = {
  "vless-vision-in": "vision",
  "tcp-reality-in": "tcpReality",
};

function mergeDelta(
  map: DistributedProfileTrafficSample,
  kind: DistributedProfileKind,
  delta: TrafficDelta,
): void {
  if (delta.upload <= 0 && delta.download <= 0) return;
  const cur = map.get(kind) ?? { upload: 0, download: 0 };
  cur.upload += delta.upload;
  cur.download += delta.download;
  map.set(kind, cur);
}

function sumTokenTrafficMap(
  raw: Map<string, TrafficDelta>,
  knownTokens: readonly string[],
): TrafficDelta {
  let upload = 0;
  let download = 0;
  for (const [rawId, delta] of raw) {
    const token = resolveSubscriberToken(rawId, knownTokens);
    if (!token) continue;
    upload += delta.upload;
    download += delta.download;
  }
  return { upload, download };
}

/**
 * Parse sing-box Clash `/connections` JSON and aggregate traffic by inbound tag metadata.
 */
export function parseSingboxConnectionsByInboundTag(stdout: string): Map<string, TrafficDelta> {
  const result = new Map<string, TrafficDelta>();
  const trimmed = stdout.trim();
  if (!trimmed) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  const conns = (parsed as { connections?: unknown }).connections;
  if (!Array.isArray(conns)) return result;

  for (const conn of conns) {
    if (!conn || typeof conn !== "object") continue;
    const meta = (conn as { metadata?: unknown }).metadata;
    if (!meta || typeof meta !== "object") continue;
    const inbound =
      (meta as { inbound?: unknown }).inbound ??
      (meta as { inboundName?: unknown }).inboundName ??
      (meta as { inboundTag?: unknown }).inboundTag;
    if (typeof inbound !== "string" || !inbound) continue;
    const up = Number((conn as { upload?: unknown }).upload);
    const down = Number((conn as { download?: unknown }).download);
    const upload = Number.isFinite(up) && up > 0 ? Math.floor(up) : 0;
    const download = Number.isFinite(down) && down > 0 ? Math.floor(down) : 0;
    if (upload === 0 && download === 0) continue;
    const cur = result.get(inbound) ?? { upload: 0, download: 0 };
    cur.upload += upload;
    cur.download += download;
    result.set(inbound, cur);
  }
  return result;
}

export function resolveEnabledDistributedProfileKinds(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): Set<DistributedProfileKind> {
  const enabled = new Set<DistributedProfileKind>(["hysteria2", "tuic"]);
  if (secrets.hy2ObfsPasswordB?.trim()) {
    enabled.add("hysteria2b");
  }
  if (isFastRuProfileActive(config, secrets)) {
    enabled.add("fast");
  }
  const vlessenc = secrets.exitXrayVlessencDecryption?.trim();
  const includeXhttpH3 =
    Boolean(vlessenc) &&
    !config.adoption &&
    process.env.RELAY_E2E_LOCAL_XRAY !== "1" &&
    config.relayE2eDockerMode !== true;
  if (includeXhttpH3) {
    enabled.add("xhttpH3");
  }
  if (shouldRenderExitXraySidecar(config, secrets)) {
    enabled.add("xhttpSelfsteal");
    enabled.add("xhttpReality");
  }
  if (shouldRenderVisionSidecar(config, secrets)) {
    enabled.add("vision");
    if (secrets.panelRealityByTag?.["relay-tcp-reality"]?.privateKeyB64) {
      enabled.add("tcpReality");
    }
  }
  if (activeCdnFallback(config)) {
    enabled.add("cdn");
  }
  return enabled;
}

export type ProbeSectionsInput = Record<string, string>;

export function aggregateDistributedProfileTrafficFromProbeSections(opts: {
  sections: ProbeSectionsInput;
  knownTokens: readonly string[];
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  /** Prior sing-box connection snapshot per cache key (for delta-based fallback). */
  singboxConnSnapshot: Map<string, Map<string, TrafficDelta>>;
}): { traffic: DistributedProfileTrafficSample; nextSnapshots: Map<string, Map<string, TrafficDelta>> } {
  const traffic: DistributedProfileTrafficSample = new Map();
  const nextSnapshots = new Map<string, Map<string, TrafficDelta>>();
  const { sections, knownTokens } = opts;

  mergeDelta(traffic, "hysteria2", sumTokenTrafficMap(parseHy2TrafficJson(sections.hy2_traffic ?? ""), knownTokens));
  mergeDelta(traffic, "hysteria2b", sumTokenTrafficMap(parseHy2TrafficJson(sections.hy2b_traffic ?? ""), knownTokens));

  const tuicV2ray = parseV2rayStatsGrpcBase64(sections.sb_tuic_v2ray ?? "");
  if (tuicV2ray) {
    mergeDelta(traffic, "tuic", sumTokenTrafficMap(tuicV2ray, knownTokens));
  } else {
    const key = "tuic";
    const parsed = parseSingboxClashConnections(sections.sb_tuic ?? "", opts.singboxConnSnapshot.get(key) ?? new Map());
    nextSnapshots.set(key, parsed.nextByConnId);
    mergeDelta(traffic, "tuic", sumTokenTrafficMap(parsed.deltas, knownTokens));
  }

  const fastV2ray = parseV2rayStatsGrpcBase64(sections.sb_entry_fast_v2ray ?? "");
  if (fastV2ray) {
    mergeDelta(traffic, "fast", sumTokenTrafficMap(fastV2ray, knownTokens));
  } else {
    const key = "entry_fast";
    const parsed = parseSingboxClashConnections(
      sections.sb_entry_fast ?? "",
      opts.singboxConnSnapshot.get(key) ?? new Map(),
    );
    nextSnapshots.set(key, parsed.nextByConnId);
    mergeDelta(traffic, "fast", sumTokenTrafficMap(parsed.deltas, knownTokens));
  }

  const visionV2ray = parseV2rayStatsGrpcBase64(sections.sb_vision_v2ray ?? "");
  if (visionV2ray) {
    mergeDelta(traffic, "vision", sumTokenTrafficMap(visionV2ray, knownTokens));
  } else {
    const visionConn = sections.sb_vision ?? "";
    const byInbound = parseSingboxConnectionsByInboundTag(visionConn);
    if (byInbound.size > 0) {
      for (const [inboundTag, delta] of byInbound) {
        const kind = SINGBOX_INBOUND_TO_KIND[inboundTag];
        if (kind) mergeDelta(traffic, kind, delta);
      }
    } else {
      const key = "vision";
      const parsed = parseSingboxClashConnections(visionConn, opts.singboxConnSnapshot.get(key) ?? new Map());
      nextSnapshots.set(key, parsed.nextByConnId);
      mergeDelta(traffic, "vision", sumTokenTrafficMap(parsed.deltas, knownTokens));
    }
  }

  if (sections.xray_inbound?.trim()) {
    const byInbound = parseXrayInboundStatsQueryOutput(sections.xray_inbound);
    for (const [tag, delta] of byInbound) {
      const kind = XRAY_INBOUND_TO_KIND[tag];
      if (kind) mergeDelta(traffic, kind, delta);
    }
  }

  const xrayUserTotal = sumUserTrafficTotals(sections.xray_exit ?? "");
  // Legacy xhttp-h3 shares the exit xray user stats namespace when inbound stats missing.
  if (!traffic.has("xhttpH3") && xrayUserTotal.upload + xrayUserTotal.download > 0) {
    const inbounds = parseXrayInboundStatsQueryOutput(sections.xray_exit ?? "");
    if (inbounds.size === 0) {
      mergeDelta(traffic, "xhttpH3", sumTokenTrafficMap(parseXrayStatsQueryOutput(sections.xray_exit ?? ""), knownTokens));
    }
  }

  if (sections.xray_cdn?.trim()) {
    mergeDelta(traffic, "cdn", sumTokenTrafficMap(parseXrayStatsQueryOutput(sections.xray_cdn ?? ""), knownTokens));
  }

  return { traffic, nextSnapshots };
}

export function probeDistributedProfileAvailability(opts: {
  sections: ProbeSectionsInput;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  probedAt: string;
}): DistributedProfileProbeResult[] {
  const enabled = resolveEnabledDistributedProfileKinds(opts.config, opts.secrets);
  const results: DistributedProfileProbeResult[] = [];

  const push = (kind: DistributedProfileKind, ok: boolean, error: string | null): void => {
    const prev = results.find((r) => r.kind === kind);
    if (prev) {
      prev.ok = prev.ok || ok;
      if (!prev.error && error) prev.error = error;
      return;
    }
    results.push({ kind, ok, latencyMs: null, error });
  };

  const checkSection = (kind: DistributedProfileKind, sectionKey: string, parse: (s: string) => boolean): void => {
    if (!enabled.has(kind)) return;
    const raw = opts.sections[sectionKey] ?? "";
    let ok = false;
    let error: string | null = null;
    try {
      ok = raw.trim().length > 0 && parse(raw);
      if (!ok) error = raw.trim() ? "parse_failed" : "empty_probe";
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 120) : "probe_error";
    }
    push(kind, ok, error);
  };

  checkSection("hysteria2", "hy2_traffic", () => true);
  checkSection("hysteria2b", "hy2b_traffic", () => true);
  checkSection("tuic", "sb_tuic_v2ray", (s) => parseV2rayStatsGrpcBase64(s) !== null);
  checkSection("fast", "sb_entry_fast_v2ray", (s) => parseV2rayStatsGrpcBase64(s) !== null);
  checkSection("vision", "sb_vision_v2ray", (s) => parseV2rayStatsGrpcBase64(s) !== null);
  checkSection("xhttpH3", "xray_inbound", (s) => listXrayInboundTagsFromStatsOutput(s).has("xhttp-h3-in"));
  checkSection("xhttpSelfsteal", "xray_inbound", (s) =>
    listXrayInboundTagsFromStatsOutput(s).has("xhttp-selfsteal-in"),
  );
  checkSection("xhttpReality", "xray_inbound", (s) =>
    listXrayInboundTagsFromStatsOutput(s).has("xhttp-reality-in"),
  );
  checkSection("cdn", "xray_cdn", () => true);

  if (enabled.has("tcpReality")) {
    const raw = opts.sections.sb_vision ?? "";
    const byInbound = parseSingboxConnectionsByInboundTag(raw);
    const ok =
      raw.trim().length > 0 &&
      (byInbound.has("tcp-reality-in") || parseV2rayStatsGrpcBase64(opts.sections.sb_vision_v2ray ?? "") !== null);
    push("tcpReality", ok, ok ? null : "empty_probe");
  }

  return results;
}