import type { Database } from "bun:sqlite";
import { resolveChainSegmentProbePort } from "./chainSegmentProbePort";

export type ChainTunnelSegment = {
  chainId: number;
  chainName: string;
  segmentIndex: number;
  fromHopPosition: number;
  toHopPosition: number;
  fromProfileId: number;
  toProfileId: number;
  fromLabel: string;
  toLabel: string;
  hopCount: number;
};

type HopRow = {
  chain_id: number;
  chain_name: string;
  position: number;
  vpn_profile_id: number;
  vpn_label: string;
};

export function listChainTunnelSegments(db: Database): ChainTunnelSegment[] {
  const hops = db
    .query<HopRow, []>(
      `SELECT c.id AS chain_id, c.name AS chain_name, ch.position, ch.vpn_profile_id, p.label AS vpn_label
       FROM chains c
       JOIN chain_hops ch ON ch.chain_id = c.id
       JOIN vpn_profiles p ON p.id = ch.vpn_profile_id
       ORDER BY c.id ASC, ch.position ASC`,
    )
    .all();

  const byChain = new Map<number, HopRow[]>();
  for (const h of hops) {
    const list = byChain.get(h.chain_id) ?? [];
    list.push(h);
    byChain.set(h.chain_id, list);
  }

  const segments: ChainTunnelSegment[] = [];
  for (const [chainId, chainHops] of byChain) {
    if (chainHops.length < 2) continue;
    const chainName = chainHops[0]?.chain_name ?? `Chain ${chainId}`;
    for (let i = 0; i < chainHops.length - 1; i++) {
      const from = chainHops[i]!;
      const to = chainHops[i + 1]!;
      segments.push({
        chainId,
        chainName,
        segmentIndex: i,
        fromHopPosition: from.position,
        toHopPosition: to.position,
        fromProfileId: from.vpn_profile_id,
        toProfileId: to.vpn_profile_id,
        fromLabel: from.vpn_label,
        toLabel: to.vpn_label,
        hopCount: chainHops.length,
      });
    }
  }
  return segments;
}

/** Ensure metrics rows exist for every chain segment (idempotent). */
export function ensureChainSegmentMetricRows(db: Database, segments: ChainTunnelSegment[]): void {
  const tx = db.transaction(() => {
    for (const s of segments) {
      const probePort = resolveChainSegmentProbePort(db, s);
      db.query(
        `INSERT OR IGNORE INTO chain_segment_tunnel_metrics (
           chain_id, segment_index, from_hop_position, to_hop_position,
           from_profile_id, to_profile_id, probe_port
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.chainId,
        s.segmentIndex,
        s.fromHopPosition,
        s.toHopPosition,
        s.fromProfileId,
        s.toProfileId,
        probePort,
      );

      const existing = db
        .query<{ probe_port: number }, [number, number]>(
          `SELECT probe_port FROM chain_segment_tunnel_metrics
           WHERE chain_id = ? AND segment_index = ?`,
        )
        .get(s.chainId, s.segmentIndex);
      if (existing && existing.probe_port !== probePort) {
        db.query(
          `UPDATE chain_segment_tunnel_metrics
           SET probe_port = ?,
               probe_samples_json = '[]',
               last_error = NULL,
               last_error_at = NULL,
               last_probe_at = NULL,
               last_latency_ms = NULL,
               updated_at = datetime('now')
           WHERE chain_id = ? AND segment_index = ?`,
        ).run(probePort, s.chainId, s.segmentIndex);
      }
    }
  });
  tx();
}