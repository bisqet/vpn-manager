import type { Database } from "bun:sqlite";
import {
  listRelaySubscriberIdsAndTokens,
  listRelaySubscriberTokensForPair,
  listRelaySubscriberTrafficMeta,
} from "../db/relaySubscriberSecrets";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
  type ProfileSshTarget,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { effectiveCdnFallback, withEffectiveCdnConfig } from "../cdnEndpoints/effective";
import { decryptRelaySecrets } from "./relaySecretsCrypto";
import {
  deriveRelayStatsSecret,
  RELAY_STATS_PORTS,
  xrayCdnStatsPort,
} from "./relayStatsConfig";
import { buildRelayRenderContext, statsPort, type RelayStatsPortKey } from "./relayRenderContext";
import { relayPairConfigSchema, type RelayPairConfig } from "./types";
import { isTieredIsolatedPair } from "./isolatedRelay";
import { RELAY_XRAY_BIN } from "./relayXrayBinary";
import {
  aggregateDistributedProfileTrafficFromProbeSections,
  probeDistributedProfileAvailability,
  resolveEnabledDistributedProfileKinds,
} from "../observability/distributedProfileAggregate";
import { recordDistributedProfileObservability } from "../observability/distributedProfileStore";
import {
  buildRelayEntryOnChainLogProbeSnippet,
  buildRelayExitOnChainLogProbeSnippet,
  ingestRelayOnChainFromProbeStdout,
} from "../observability/onChainRelayIngest";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import { findVpnUserIdBySubscriptionToken } from "../db/vpnUserTokens";
import { reconcileUserLimits } from "../users/userLimitEnforcement";
import { afterSubscriptionCacheTrafficMutation } from "../subscriptions/subscriptionCacheInvalidate";

export type TrafficDelta = {
  upload: number;
  download: number;
};

export type SingboxConnSnapshot = Map<string, TrafficDelta>;

const USER_TRAFFIC_STAT_RE = /^user>>>(.+?)>>>traffic>>>(uplink|downlink)$/;

/** Remote stats/journal probes can exceed the default 16 KiB SSH capture limit. */
export const RELAY_STATS_SSH_STDOUT_LIMIT = 512 * 1024;

function logRelayTrafficCollectorWarning(
  relayPairId: number,
  context: string,
  err: unknown,
): void {
  console.warn(
    `[relay-traffic] pair #${relayPairId} ${context}:`,
    err instanceof Error ? err.message : String(err),
  );
}

function safeNonNegativeInt(raw: unknown): number {
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Parse JSON output from `xray api statsquery --server=127.0.0.1:<port> -pattern "user>>>" -reset=true`.
 */
export function parseXrayStatsQueryOutput(stdout: string): Map<string, TrafficDelta> {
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
  const stats = (parsed as { stat?: unknown }).stat;
  if (!Array.isArray(stats)) return result;

  for (const item of stats) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const m = name.match(USER_TRAFFIC_STAT_RE);
    if (!m) continue;
    const userId = m[1]!;
    const dir = m[2]!;
    const val = safeNonNegativeInt((item as { value?: unknown }).value);
    if (val <= 0) continue;
    const cur = result.get(userId) ?? { upload: 0, download: 0 };
    if (dir === "uplink") cur.upload += val;
    else cur.download += val;
    result.set(userId, cur);
  }
  return result;
}


function readProtoVarint(buf: Uint8Array, pos: number): [bigint, number] | null {
  let val = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length && shift < 70n) {
    const b = buf[i++]!;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, i];
    shift += 7n;
  }
  return null;
}

/**
 * Parse base64-encoded raw gRPC response frame from sing-box v2ray_api
 * `/v2ray.core.app.stats.command.StatsService/QueryStats` (with `reset: true`).
 *
 * Returns `null` when the output is empty or not a valid uncompressed gRPC frame,
 * signaling callers to fall back to Clash API connection polling.
 */
export function parseV2rayStatsGrpcBase64(b64: string): Map<string, TrafficDelta> | null {
  const trimmed = b64.replace(/\s+/g, "");
  if (!trimmed) return null;

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(Buffer.from(trimmed, "base64"));
  } catch {
    return null;
  }
  // Uncompressed gRPC frame: 1-byte compressed flag (0x00) + 4-byte big-endian message length
  if (raw.length < 5 || raw[0] !== 0) return null;
  const msgLen = ((raw[1]! << 24) | (raw[2]! << 16) | (raw[3]! << 8) | raw[4]!) >>> 0;
  if (raw.length < 5 + msgLen) return null;

  const msg = raw.subarray(5, 5 + msgLen);
  const result = new Map<string, TrafficDelta>();
  const td = new TextDecoder();

  let i = 0;
  while (i < msg.length) {
    const tagRes = readProtoVarint(msg, i);
    if (!tagRes) return null;
    const [tag, p1] = tagRes;
    i = p1;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);

    if (field === 1 && wire === 2) {
      const lenRes = readProtoVarint(msg, i);
      if (!lenRes) return null;
      const [subLenBig, p2] = lenRes;
      const subLen = Number(subLenBig);
      if (subLen < 0 || p2 + subLen > msg.length) return null;
      const sub = msg.subarray(p2, p2 + subLen);
      i = p2 + subLen;

      let j = 0;
      let statName = "";
      let statValue = 0;
      while (j < sub.length) {
        const sTagRes = readProtoVarint(sub, j);
        if (!sTagRes) break;
        const [sTag, sp1] = sTagRes;
        j = sp1;
        const sf = Number(sTag >> 3n);
        const sw = Number(sTag & 7n);
        if (sf === 1 && sw === 2) {
          const nLenRes = readProtoVarint(sub, j);
          if (!nLenRes) break;
          const [nLenBig, sp2] = nLenRes;
          const nLen = Number(nLenBig);
          if (nLen < 0 || sp2 + nLen > sub.length) break;
          statName = td.decode(sub.subarray(sp2, sp2 + nLen));
          j = sp2 + nLen;
        } else if (sf === 2 && sw === 0) {
          const vRes = readProtoVarint(sub, j);
          if (!vRes) break;
          const [vBig, sp2] = vRes;
          statValue = safeNonNegativeInt(Number(vBig));
          j = sp2;
        } else if (sw === 0) {
          const skipRes = readProtoVarint(sub, j);
          if (!skipRes) break;
          j = skipRes[1];
        } else if (sw === 2) {
          const skipRes = readProtoVarint(sub, j);
          if (!skipRes) break;
          j = skipRes[1] + Number(skipRes[0]);
        } else {
          break;
        }
      }

      if (statName && statValue > 0) {
        const m = statName.match(USER_TRAFFIC_STAT_RE);
        if (m) {
          const userId = m[1]!;
          const dir = m[2]!;
          const cur = result.get(userId) ?? { upload: 0, download: 0 };
          if (dir === "uplink") cur.upload += statValue;
          else cur.download += statValue;
          result.set(userId, cur);
        }
      }
    } else if (wire === 0) {
      const skipRes = readProtoVarint(msg, i);
      if (!skipRes) return null;
      i = skipRes[1];
    } else if (wire === 2) {
      const skipRes = readProtoVarint(msg, i);
      if (!skipRes) return null;
      i = skipRes[1] + Number(skipRes[0]);
    } else {
      return null;
    }
  }

  return result;
}

/**
 * Parse JSON output from Hysteria2 `GET /traffic?clear=1`.
 * In Hysteria2 server TrafficStats: tx = client -> server (upload), rx = server -> client (download).
 */
export function parseHy2TrafficJson(stdout: string): Map<string, TrafficDelta> {
  const result = new Map<string, TrafficDelta>();
  const trimmed = stdout.trim();
  if (!trimmed) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  for (const [userId, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const tx = safeNonNegativeInt((entry as { tx?: unknown }).tx);
    const rx = safeNonNegativeInt((entry as { rx?: unknown }).rx);
    if (tx === 0 && rx === 0) continue;
    result.set(userId, { upload: tx, download: rx });
  }
  return result;
}

/**
 * Parse JSON output from Hysteria2 `GET /online`.
 * Format: `{ "<user>": <active_connections_count> }`.
 */
export function parseHy2OnlineJson(stdout: string): Map<string, number> {
  const result = new Map<string, number>();
  const trimmed = stdout.trim();
  if (!trimmed) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  for (const [userId, rawCount] of Object.entries(parsed as Record<string, unknown>)) {
    const count = safeNonNegativeInt(rawCount);
    if (count > 0) result.set(userId, count);
  }
  return result;
}

/**
 * Parse JSON output from sing-box Clash API `GET /connections`.
 * Tracks per-connection-ID cumulative counters to emit non-negative deltas and active connection counts.
 */
export function parseSingboxClashConnections(
  stdout: string,
  prevByConnId: SingboxConnSnapshot,
): {
  deltas: Map<string, TrafficDelta>;
  online: Map<string, number>;
  nextByConnId: SingboxConnSnapshot;
} {
  const deltas = new Map<string, TrafficDelta>();
  const online = new Map<string, number>();
  const nextByConnId: SingboxConnSnapshot = new Map();
  const trimmed = stdout.trim();
  if (!trimmed) return { deltas, online, nextByConnId };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { deltas, online, nextByConnId };
  }
  if (!parsed || typeof parsed !== "object") return { deltas, online, nextByConnId };
  const conns = (parsed as { connections?: unknown }).connections;
  if (!Array.isArray(conns)) return { deltas, online, nextByConnId };

  for (const conn of conns) {
    if (!conn || typeof conn !== "object") continue;
    const id = (conn as { id?: unknown }).id;
    const meta = (conn as { metadata?: unknown }).metadata;
    if (typeof id !== "string" || !meta || typeof meta !== "object") continue;
    const user = (meta as { user?: unknown }).user;
    if (typeof user !== "string" || !user) continue;

    const up = safeNonNegativeInt((conn as { upload?: unknown }).upload);
    const down = safeNonNegativeInt((conn as { download?: unknown }).download);
    nextByConnId.set(id, { upload: up, download: down });

    online.set(user, (online.get(user) ?? 0) + 1);

    const prev = prevByConnId.get(id);
    const dUp = prev ? Math.max(0, up - prev.upload) : up;
    const dDown = prev ? Math.max(0, down - prev.download) : down;
    if (dUp > 0 || dDown > 0) {
      const cur = deltas.get(user) ?? { upload: 0, download: 0 };
      cur.upload += dUp;
      cur.download += dDown;
      deltas.set(user, cur);
    }
  }

  return { deltas, online, nextByConnId };
}

/**
 * Resolve a raw stats user identifier (Xray email, Hysteria2 user, sing-box user)
 * back to the canonical subscriber token. Supports both exact token and
 * `cdn-<token.slice(0, 8)>@vpn-manager.local`.
 */
export function resolveSubscriberToken(rawId: string, knownTokens: readonly string[]): string | null {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed === "_vpnmgr_locked") return null;
  if (knownTokens.includes(trimmed)) return trimmed;
  const cdnMatch = trimmed.match(/^cdn-([A-Za-z0-9_-]{8})@vpn-manager\.local$/);
  if (cdnMatch) {
    const prefix = cdnMatch[1]!;
    const hit = knownTokens.find((t) => t.startsWith(prefix));
    if (hit) return hit;
  }
  return null;
}

/** Parse sections delimited by `===SECTION:<name>===`. */
export function parseDelimitedProbeOutput(stdout: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const re = /^===SECTION:([A-Za-z0-9_-]+)===$/gm;
  const matches = [...stdout.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const name = m[1]!;
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? stdout.length) : stdout.length;
    sections[name] = stdout.slice(start, end).trim();
  }
  return sections;
}

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a curl HTTP/2 cleartext (h2c) gRPC unary call to sing-box v2ray_api
 * `StatsService.QueryStats({ pattern: "user>>>", reset: true })`, emitting base64.
 */
function buildSingboxV2rayStatsQueryCmd(port: number): string {
  return `printf '\\x00\\x00\\x00\\x00\\x0b\\x0a\\x07user>>>\\x10\\x01' | curl -sS -m 3 --http2-prior-knowledge -X POST -H "Content-Type: application/grpc" -H "TE: trailers" --data-binary @- "http://127.0.0.1:${port}/v2ray.core.app.stats.command.StatsService/QueryStats" 2>/dev/null | base64 -w0 || true`;
}

type ExitStatsPorts = {
  hy2: number;
  hy2b: number;
  xrayExit: number;
  singboxTuic: number;
  singboxVision: number;
  singboxTuicV2ray: number;
  singboxVisionV2ray: number;
};

function exitStatsPortsFromConfig(config: RelayPairConfig, relayPairId: number): ExitStatsPorts {
  if (config.allocatedPorts) {
    const ctx = buildRelayRenderContext({
      pairId: relayPairId,
      entryProfileId: 0,
      exitProfileId: 0,
      config,
    });
    const pick = (key: RelayStatsPortKey) => statsPort(ctx, key);
    return {
      hy2: pick("hy2"),
      hy2b: pick("hy2b"),
      xrayExit: pick("xrayExit"),
      singboxTuic: pick("singboxTuic"),
      singboxVision: pick("singboxVision"),
      singboxTuicV2ray: pick("singboxTuicV2ray"),
      singboxVisionV2ray: pick("singboxVisionV2ray"),
    };
  }
  return { ...RELAY_STATS_PORTS };
}

export function buildExitStatsProbeScript(opts: {
  statsSecret: string;
  xrayCdnPort?: number | null;
  statsPorts?: ExitStatsPorts;
  xrayBin?: string;
}): string {
  const ports = opts.statsPorts ?? { ...RELAY_STATS_PORTS };
  const sec = shSingleQuote(opts.statsSecret);
  const xrayBinSetup =
    opts.xrayBin != null
      ? `xray_bin=${shSingleQuote(opts.xrayBin)}
if [ ! -x "$xray_bin" ]; then xray_bin=/usr/local/bin/xray; fi`
      : "";
  const xrayCmd = opts.xrayBin != null ? `"$xray_bin"` : "/usr/local/bin/xray";
  const lines = [
    "#!/bin/bash",
    "set +e",
    ...(xrayBinSetup ? [xrayBinSetup] : []),
    `echo "===SECTION:hy2_traffic==="`,
    `curl -sS -m 3 -H "Authorization: "${sec} "http://127.0.0.1:${ports.hy2}/traffic?clear=1" 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:hy2_online==="`,
    `curl -sS -m 3 -H "Authorization: "${sec} "http://127.0.0.1:${ports.hy2}/online" 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:hy2b_traffic==="`,
    `curl -sS -m 3 -H "Authorization: "${sec} "http://127.0.0.1:${ports.hy2b}/traffic?clear=1" 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:hy2b_online==="`,
    `curl -sS -m 3 -H "Authorization: "${sec} "http://127.0.0.1:${ports.hy2b}/online" 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:xray_exit==="`,
    `${xrayCmd} api statsquery --server=127.0.0.1:${ports.xrayExit} -pattern "user>>>" -reset=true 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:xray_inbound==="`,
    `${xrayCmd} api statsquery --server=127.0.0.1:${ports.xrayExit} -pattern "inbound>>>" -reset=true 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:sb_tuic_v2ray==="`,
    buildSingboxV2rayStatsQueryCmd(ports.singboxTuicV2ray),
    "echo",
    `echo "===SECTION:sb_tuic==="`,
    `curl -sS -m 3 -H "Authorization: Bearer "${sec} "http://127.0.0.1:${ports.singboxTuic}/connections" 2>/dev/null || true`,
    "echo",
    `echo "===SECTION:sb_vision_v2ray==="`,
    buildSingboxV2rayStatsQueryCmd(ports.singboxVisionV2ray),
    "echo",
    `echo "===SECTION:sb_vision==="`,
    `curl -sS -m 3 -H "Authorization: Bearer "${sec} "http://127.0.0.1:${ports.singboxVision}/connections" 2>/dev/null || true`,
    "echo",
  ];
  if (opts.xrayCdnPort) {
    lines.push(
      `echo "===SECTION:xray_cdn==="`,
      `${xrayCmd} api statsquery --server=127.0.0.1:${opts.xrayCdnPort} -pattern "user>>>" -reset=true 2>/dev/null || true`,
      "echo",
    );
  }
  return lines.join("\n") + "\n";
}

/** @deprecated Hysteria2 Fast entry stats removed; kept for callers that still invoke the helper. */
export function buildEntryStatsProbeScript(_opts: { statsSecret: string }): string {
  return "#!/bin/bash\nset +e\n";
}

export function buildEntryMetaJsonUpdateScript(
  updates: Array<{ token: string; name: string; upload: number; download: number; total: number; expire: number }>,
): string {
  if (updates.length === 0) return "";
  const lines = ["#!/bin/bash", "set +e"];
  for (const u of updates) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(u.token)) continue;
    const payload = JSON.stringify({
      name: u.name,
      upload: u.upload,
      download: u.download,
      total: u.total,
      expire: u.expire,
    });
    const dir = `/var/lib/vpn-subs/users/${u.token}`;
    lines.push(
      `if [ -d ${shSingleQuote(dir)} ]; then printf '%s\n' ${shSingleQuote(payload)} > ${shSingleQuote(`${dir}/meta.json.tmp`)} && mv ${shSingleQuote(`${dir}/meta.json.tmp`)} ${shSingleQuote(`${dir}/meta.json`)}; fi`,
    );
  }
  return lines.join("\n") + "\n";
}

function mergeTrafficMaps(
  target: Map<string, TrafficDelta>,
  source: Map<string, TrafficDelta>,
  knownTokens: readonly string[],
): void {
  for (const [rawId, delta] of source) {
    const token = resolveSubscriberToken(rawId, knownTokens);
    if (!token) continue;
    const cur = target.get(token) ?? { upload: 0, download: 0 };
    cur.upload += delta.upload;
    cur.download += delta.download;
    target.set(token, cur);
  }
}

function mergeOnlineMaps(
  target: Map<string, number>,
  source: Map<string, number>,
  knownTokens: readonly string[],
): void {
  for (const [rawId, count] of source) {
    const token = resolveSubscriberToken(rawId, knownTokens);
    if (!token) continue;
    target.set(token, (target.get(token) ?? 0) + count);
  }
}

type ProfileSshRow = {
  host: string;
  ssh_port: number;
  ssh_user: string;
  ssh_password_ciphertext: Uint8Array;
  ssh_password_nonce: Uint8Array;
};

async function loadProfileSshConn(
  db: Database,
  masterKey: Uint8Array,
  profileId: number,
): Promise<ProfileSshTarget | null> {
  const row = db
    .query<ProfileSshRow, [number]>(
      "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
    )
    .get(profileId);
  if (!row) return null;
  const credential = await decryptSshCredential(
    masterKey,
    row.ssh_password_ciphertext,
    row.ssh_password_nonce,
  );
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: row.host, port: row.ssh_port });
  return buildProfileSshTarget(endpoint, {
    host: row.host,
    port: row.ssh_port,
    user: row.ssh_user,
    credential,
  });
}

/**
 * Atomically accumulate traffic deltas and online counts into relay_subscribers and vpn_users.
 */
export function applyRelayPairTrafficDeltas(opts: {
  db: Database;
  relayPairId: number;
  deltasByToken: Map<string, TrafficDelta>;
  onlineByToken: Map<string, number>;
}): { updatedSubscribers: number; updatedUsers: number } {
  const { db, relayPairId, deltasByToken, onlineByToken } = opts;

  const subs = listRelaySubscriberIdsAndTokens(db, relayPairId);

  let updatedSubscribers = 0;
  const userDeltas = new Map<string, { upload: number; download: number; online: number }>();

  const tx = db.transaction(() => {
    for (const sub of subs) {
      const delta = deltasByToken.get(sub.token) ?? { upload: 0, download: 0 };
      const online = onlineByToken.get(sub.token) ?? 0;

      if (delta.upload > 0 || delta.download > 0) {
        db.query(
          `UPDATE relay_subscribers
           SET traffic_upload = traffic_upload + ?,
               traffic_download = traffic_download + ?,
               updated_at = datetime('now')
           WHERE id = ?`,
        ).run(delta.upload, delta.download, sub.id);
        updatedSubscribers += 1;
      }

      const resolvedUserId = sub.user_id ?? findVpnUserIdBySubscriptionToken(db, sub.token);

      if (resolvedUserId) {
        const cur = userDeltas.get(resolvedUserId) ?? { upload: 0, download: 0, online: 0 };
        cur.upload += delta.upload;
        cur.download += delta.download;
        cur.online += online;
        userDeltas.set(resolvedUserId, cur);
      }
    }

    for (const [userId, u] of userDeltas) {
      const seenActivity = u.upload > 0 || u.download > 0 || u.online > 0;
      db.query(
        `UPDATE vpn_users
         SET upload_bytes = upload_bytes + ?,
             download_bytes = download_bytes + ?,
             online_connections = ?,
             last_seen_at = CASE WHEN ? = 1 THEN datetime('now') ELSE last_seen_at END,
             stats_updated_at = datetime('now')
         WHERE id = ?`,
      ).run(u.upload, u.download, u.online, seenActivity ? 1 : 0, userId);
    }
  });

  tx();
  return { updatedSubscribers, updatedUsers: userDeltas.size };
}

const globalSingboxCache = new Map<string, SingboxConnSnapshot>();

export type PairStatsSyncResult = {
  relayPairId: number;
  ok: boolean;
  updatedSubscribers: number;
  updatedUsers: number;
  error?: string;
};

export async function syncRelayPairTrafficStats(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  singboxCache?: Map<string, SingboxConnSnapshot>;
}): Promise<PairStatsSyncResult> {
  const { db, masterKey, relayPairId, sshExec } = opts;
  const cache = opts.singboxCache ?? globalSingboxCache;

  const pair = db
    .query<
      {
        id: number;
        entry_profile_id: number;
        exit_profile_id: number;
        config_json: string;
        secrets_ciphertext: Uint8Array | null;
        secrets_nonce: Uint8Array | null;
        apply_status: string;
      },
      [number]
    >(
      "SELECT id, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status FROM relay_pairs WHERE id = ?",
    )
    .get(relayPairId);

  if (!pair || !pair.secrets_ciphertext || !pair.secrets_nonce) {
    return {
      relayPairId,
      ok: false,
      updatedSubscribers: 0,
      updatedUsers: 0,
      error: "Relay pair or secrets not found",
    };
  }

  let config: RelayPairConfig;
  let statsSecret: string;
  let pairSecrets: Awaited<ReturnType<typeof decryptRelaySecrets>>;
  try {
    config = withEffectiveCdnConfig(
      db,
      relayPairConfigSchema.parse(JSON.parse(pair.config_json)),
    );
    pairSecrets = await decryptRelaySecrets(
      masterKey,
      pair.secrets_ciphertext,
      pair.secrets_nonce,
    );
    statsSecret = deriveRelayStatsSecret(pairSecrets.subscriptionSyncKey);
  } catch (err) {
    return {
      relayPairId,
      ok: false,
      updatedSubscribers: 0,
      updatedUsers: 0,
      error: err instanceof Error ? err.message : "Failed to parse relay pair config/secrets",
    };
  }

  const knownTokens = listRelaySubscriberTokensForPair(db, relayPairId);

  const deltasByToken = new Map<string, TrafficDelta>();
  const onlineByToken = new Map<string, number>();

  const exitConn = await loadProfileSshConn(db, masterKey, pair.exit_profile_id);
  if (!exitConn) {
    return {
      relayPairId,
      ok: false,
      updatedSubscribers: 0,
      updatedUsers: 0,
      error: "Exit SSH profile not found",
    };
  }

  const cdn = effectiveCdnFallback(db, config);
  const xrayCdnPort = cdn ? xrayCdnStatsPort(cdn.xrayCdnListenPort) : null;
  const statsPorts = exitStatsPortsFromConfig(config, relayPairId);
  const probeSections: Record<string, string> = {};

  const exitStatsStdoutLimit = RELAY_STATS_SSH_STDOUT_LIMIT;
  try {
    const exitRes = await execSshWithMgmtTunnelFallback(sshExec, exitConn, {
      remoteScript: buildExitStatsProbeScript({
        statsSecret,
        xrayCdnPort,
        statsPorts,
        xrayBin: isTieredIsolatedPair(config) ? RELAY_XRAY_BIN : undefined,
      }),
      timeoutMs: 20_000,
      stdoutLimit: exitStatsStdoutLimit,
    });
    const sections = parseDelimitedProbeOutput(exitRes.stdout);
    Object.assign(probeSections, sections);

    mergeTrafficMaps(deltasByToken, parseHy2TrafficJson(sections.hy2_traffic ?? ""), knownTokens);
    mergeOnlineMaps(onlineByToken, parseHy2OnlineJson(sections.hy2_online ?? ""), knownTokens);

    mergeTrafficMaps(deltasByToken, parseHy2TrafficJson(sections.hy2b_traffic ?? ""), knownTokens);
    mergeOnlineMaps(onlineByToken, parseHy2OnlineJson(sections.hy2b_online ?? ""), knownTokens);

    mergeTrafficMaps(
      deltasByToken,
      parseXrayStatsQueryOutput(sections.xray_exit ?? ""),
      knownTokens,
    );

    if (xrayCdnPort) {
      mergeTrafficMaps(
        deltasByToken,
        parseXrayStatsQueryOutput(sections.xray_cdn ?? ""),
        knownTokens,
      );
    }

    const tuicKey = `${relayPairId}:tuic`;
    const tuicV2ray = parseV2rayStatsGrpcBase64(sections.sb_tuic_v2ray ?? "");
    const tuicParsed = parseSingboxClashConnections(
      sections.sb_tuic ?? "",
      cache.get(tuicKey) ?? new Map(),
    );
    cache.set(tuicKey, tuicParsed.nextByConnId);
    mergeTrafficMaps(deltasByToken, tuicV2ray ?? tuicParsed.deltas, knownTokens);
    mergeOnlineMaps(onlineByToken, tuicParsed.online, knownTokens);

    const visionKey = `${relayPairId}:vision`;
    const visionV2ray = parseV2rayStatsGrpcBase64(sections.sb_vision_v2ray ?? "");
    const visionParsed = parseSingboxClashConnections(
      sections.sb_vision ?? "",
      cache.get(visionKey) ?? new Map(),
    );
    cache.set(visionKey, visionParsed.nextByConnId);
    mergeTrafficMaps(deltasByToken, visionV2ray ?? visionParsed.deltas, knownTokens);
    mergeOnlineMaps(onlineByToken, visionParsed.online, knownTokens);
  } catch (err) {
    logRelayTrafficCollectorWarning(relayPairId, "exit stats probe failed", err);
    return {
      relayPairId,
      ok: false,
      updatedSubscribers: 0,
      updatedUsers: 0,
      error: `Exit stats probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const onChainNowMs = Date.now();
  try {
    const exitOnChainRes = await execSshWithMgmtTunnelFallback(sshExec, exitConn, {
      remoteScript: buildRelayExitOnChainLogProbeSnippet(db, relayPairId),
      timeoutMs: 15_000,
      stdoutLimit: RELAY_STATS_SSH_STDOUT_LIMIT,
    });
    ingestRelayOnChainFromProbeStdout({
      db,
      relayPairId,
      stdout: exitOnChainRes.stdout,
      nowMs: onChainNowMs,
    });
  } catch (err) {
    logRelayTrafficCollectorWarning(relayPairId, "exit on-chain journal read failed", err);
  }

  const entryConnForOnChain = await loadProfileSshConn(db, masterKey, pair.entry_profile_id);
  if (entryConnForOnChain) {
    try {
      const entryOnChainRes = await execSshWithMgmtTunnelFallback(sshExec, entryConnForOnChain, {
        remoteScript: buildRelayEntryOnChainLogProbeSnippet(db, relayPairId),
        timeoutMs: 15_000,
        stdoutLimit: RELAY_STATS_SSH_STDOUT_LIMIT,
      });
      ingestRelayOnChainFromProbeStdout({
        db,
        relayPairId,
        stdout: entryOnChainRes.stdout,
        nowMs: onChainNowMs,
      });
    } catch (err) {
      logRelayTrafficCollectorWarning(relayPairId, "entry on-chain journal read failed", err);
    }
  }
  const probedAt = new Date().toISOString();
  const nowMs = Date.now();
  try {
    const obsSnapshots = new Map<string, Map<string, TrafficDelta>>();
    obsSnapshots.set("tuic", cache.get(`${relayPairId}:tuic`) ?? new Map());
    obsSnapshots.set("vision", cache.get(`${relayPairId}:vision`) ?? new Map());
    const { traffic, nextSnapshots } = aggregateDistributedProfileTrafficFromProbeSections({
      sections: probeSections,
      knownTokens,
      config,
      secrets: pairSecrets,
      singboxConnSnapshot: obsSnapshots,
    });
    for (const [key, snap] of nextSnapshots) {
      const cacheKey =
        key === "tuic" ? `${relayPairId}:tuic` : key === "vision" ? `${relayPairId}:vision` : `${relayPairId}:${key}`;
      cache.set(cacheKey, snap);
    }
    const enabledKinds = resolveEnabledDistributedProfileKinds(config, pairSecrets);
    const probes = probeDistributedProfileAvailability({
      sections: probeSections,
      config,
      secrets: pairSecrets,
      probedAt,
    });
    recordDistributedProfileObservability({
      db,
      relayPairId,
      nowMs,
      probedAt,
      traffic,
      probes,
      enabledKinds,
    });
  } catch (err) {
    logRelayTrafficCollectorWarning(relayPairId, "distributed profile observability persist failed", err);
  }

  const applied = applyRelayPairTrafficDeltas({
    db,
    relayPairId,
    deltasByToken,
    onlineByToken,
  });

  const entryConn = await loadProfileSshConn(db, masterKey, pair.entry_profile_id);

  // Best-effort refresh of entry /var/lib/vpn-subs/users/<token>/meta.json when counters changed
  if (entryConn && applied.updatedSubscribers > 0) {
    try {
      const metaRows = listRelaySubscriberTrafficMeta(db, relayPairId);
      const script = buildEntryMetaJsonUpdateScript(
        metaRows.map((r) => ({
          token: r.token,
          name: r.display_name,
          upload: r.traffic_upload,
          download: r.traffic_download,
          total: r.traffic_total,
          expire: r.traffic_expire,
        })),
      );
      if (script) {
        await execSshWithMgmtTunnelFallback(sshExec, entryConn, {
          remoteScript: script,
          timeoutMs: 15_000,
          stdoutLimit: RELAY_STATS_SSH_STDOUT_LIMIT,
        });
      }
    } catch (err) {
      logRelayTrafficCollectorWarning(relayPairId, "entry meta.json refresh failed", err);
    }
  }

  return {
    relayPairId,
    ok: true,
    updatedSubscribers: applied.updatedSubscribers,
    updatedUsers: applied.updatedUsers,
  };
}

export async function syncAllRelayTrafficStats(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  singboxCache?: Map<string, SingboxConnSnapshot>;
}): Promise<{
  syncedPairs: number;
  results: PairStatsSyncResult[];
  errors: string[];
  affectsSubscriptionUserinfo: boolean;
}> {
  if (!isPrimaryPanel(opts.db)) {
    return { syncedPairs: 0, results: [], errors: [], affectsSubscriptionUserinfo: false };
  }
  const pairs = opts.db
    .query<{ id: number }, []>(
      "SELECT id FROM relay_pairs WHERE apply_status IN ('applied', 'degraded') AND stopped_at IS NULL ORDER BY id ASC",
    )
    .all();

  const results: PairStatsSyncResult[] = [];
  const errors: string[] = [];
  let syncedPairs = 0;

  let affectsSubscriptionUserinfo = false;

  for (const p of pairs) {
    const res = await syncRelayPairTrafficStats({
      db: opts.db,
      masterKey: opts.masterKey,
      relayPairId: p.id,
      sshExec: opts.sshExec,
      singboxCache: opts.singboxCache,
    });
    results.push(res);
    if (res.ok) {
      syncedPairs += 1;
      if (res.updatedSubscribers > 0 || res.updatedUsers > 0) {
        affectsSubscriptionUserinfo = true;
      }
    } else if (res.error) {
      errors.push(`Pair #${p.id}: ${res.error}`);
    }
  }

  return { syncedPairs, results, errors, affectsSubscriptionUserinfo };
}

let collectorHandle: ReturnType<typeof setInterval> | null = null;
let collectorInFlight = false;

export function startTrafficStatsCollector(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  intervalMs?: number;
}): void {
  stopTrafficStatsCollector();
  const intervalMs = opts.intervalMs ?? 60_000;
  const tick = async () => {
    if (collectorInFlight) return;
    collectorInFlight = true;
    let affectsSubscriptionUserinfo = false;
    try {
      const sync = await syncAllRelayTrafficStats({
        db: opts.db,
        masterKey: opts.masterKey,
        sshExec: opts.sshExec,
      });
      affectsSubscriptionUserinfo = sync.affectsSubscriptionUserinfo;
    } catch (err) {
      console.warn(
        "[relay-traffic] background traffic stats sync failed:",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      try {
        await reconcileUserLimits({
          db: opts.db,
          masterKey: opts.masterKey,
          sshExec: opts.sshExec,
        });
      } catch (err) {
        console.warn(
          "[relay-traffic] user limit reconcile failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
      afterSubscriptionCacheTrafficMutation(
        opts.db,
        opts.masterKey,
        affectsSubscriptionUserinfo,
      );
      collectorInFlight = false;
    }
  };
  collectorHandle = setInterval(() => {
    void tick();
  }, intervalMs);
}

export function stopTrafficStatsCollector(): void {
  if (collectorHandle) {
    clearInterval(collectorHandle);
    collectorHandle = null;
  }
}
