import type { Database } from "bun:sqlite";
import { defaultTcpConnect } from "../monitoring/lightProbe";
import { segmentProbeDialHost } from "./segmentProbeDialHost";
import { ensureChainSegmentMetricRows, listChainTunnelSegments } from "./chainSegmentList";
import { recordChainSegmentProbe } from "./chainSegmentStore";
import { isPrimaryPanel } from "../panel/controlPlaneDb";

export type ChainSegmentProbeDeps = {
  tcpConnect?: typeof defaultTcpConnect;
  timeoutMs?: number;
};

export async function syncChainSegmentTunnelProbes(
  db: Database,
  deps: ChainSegmentProbeDeps = {},
): Promise<{ probed: number; ok: number }> {
  if (!isPrimaryPanel(db)) {
    return { probed: 0, ok: 0 };
  }
  const segments = listChainTunnelSegments(db);
  ensureChainSegmentMetricRows(db, segments);

  const tcp = deps.tcpConnect ?? defaultTcpConnect;
  const timeoutMs = deps.timeoutMs ?? 4000;
  const probedAt = new Date().toISOString();
  let probed = 0;
  let okCount = 0;

  for (const seg of segments) {
    const row = db
      .query<
        { probe_port: number; host: string; panel_hostname: string },
        [number]
      >(
        `SELECT m.probe_port, p.host, p.panel_hostname
         FROM chain_segment_tunnel_metrics m
         JOIN vpn_profiles p ON p.id = m.to_profile_id
         WHERE m.chain_id = ? AND m.segment_index = ?`,
      )
      .get(seg.chainId, seg.segmentIndex);
    if (!row) continue;

    const host = segmentProbeDialHost({ host: row.host, panel_hostname: row.panel_hostname });
    const port = row.probe_port > 0 ? row.probe_port : 443;
    const result = await tcp(host, port, timeoutMs);
    const ok = result.ok;
    if (ok) okCount += 1;
    probed += 1;
    recordChainSegmentProbe({
      db,
      segment: seg,
      probedAt,
      ok,
      latencyMs: ok ? result.latencyMs : null,
      error: ok ? null : `TCP ${host}:${port} failed`,
    });
  }

  return { probed, ok: okCount };
}

let segmentInterval: ReturnType<typeof setInterval> | null = null;

export function startChainSegmentCollector(opts: { db: Database; intervalMs?: number }): void {
  stopChainSegmentCollector();
  const intervalMs = opts.intervalMs ?? 120_000;
  segmentInterval = setInterval(() => {
    void syncChainSegmentTunnelProbes(opts.db).catch(() => {
      /* best-effort */
    });
  }, intervalMs);
  void syncChainSegmentTunnelProbes(opts.db).catch(() => {
    /* best-effort */
  });
}

export function stopChainSegmentCollector(): void {
  if (segmentInterval) {
    clearInterval(segmentInterval);
    segmentInterval = null;
  }
}