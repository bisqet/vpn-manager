import type { Database } from "bun:sqlite";
import type { Sni443TcpProtocol } from "./constants";

export type HostSniAllocationRow = {
  relay_pair_id: number;
  purpose: string;
  sni: string;
  apply_status?: string;
  stopped_at?: string | null;
};

export function listHostSniAllocations(
  db: Database,
  entryProfileId: number,
  opts?: { forceActiveInFrontPairIds?: ReadonlySet<number> },
): { pairId: number; purpose: string; sni: string; includeInFront: boolean }[] {
  const rows = db
    .query<
      { relay_pair_id: number; purpose: string; sni: string; apply_status: string; stopped_at: string | null },
      [number]
    >(
      `SELECT h.relay_pair_id, h.purpose, h.sni, p.apply_status, p.stopped_at
       FROM host_sni_allocations h
       JOIN relay_pairs p ON p.id = h.relay_pair_id
       WHERE h.vpn_profile_id = ?
       ORDER BY h.relay_pair_id, h.purpose`,
    )
    .all(entryProfileId);
  const force = opts?.forceActiveInFrontPairIds;
  return rows.map((r) => {
    const stopped = r.stopped_at != null && r.stopped_at !== "";
    const statusOk = r.apply_status === "applied" || r.apply_status === "applying";
    const forced = force?.has(r.relay_pair_id) === true;
    return {
      pairId: r.relay_pair_id,
      purpose: r.purpose,
      sni: r.sni,
      includeInFront: forced || (statusOk && !stopped),
    };
  });
}

export type PairSniAllocationRow = {
  purpose: string;
  sni: string;
  entry_stream_port: number | null;
  exit_listen_port: number | null;
};

export function getPairSniAllocationRows(db: Database, pairId: number): PairSniAllocationRow[] {
  return db
    .query<PairSniAllocationRow, [number]>(
      `SELECT purpose, sni, entry_stream_port, exit_listen_port
       FROM host_sni_allocations WHERE relay_pair_id = ?`,
    )
    .all(pairId);
}

export function getPairSniAllocations(
  db: Database,
  pairId: number,
): Record<string, string> {
  const rows = getPairSniAllocationRows(db, pairId);
  const out: Record<string, string> = {};
  for (const r of rows) out[r.purpose] = r.sni;
  return out;
}

export function upsertPairSniListenPorts(
  db: Database,
  args: {
    pairId: number;
    purpose: Sni443TcpProtocol;
    entryStreamPort: number | null;
    exitListenPort: number | null;
  },
): void {
  db.query(
    `UPDATE host_sni_allocations
     SET entry_stream_port = ?, exit_listen_port = ?
     WHERE relay_pair_id = ? AND purpose = ?`,
  ).run(args.entryStreamPort, args.exitListenPort, args.pairId, args.purpose);
}

export function upsertPairSniAllocation(
  db: Database,
  args: {
    entryProfileId: number;
    pairId: number;
    purpose: Sni443TcpProtocol;
    sni: string;
  },
): void {
  db.query(
    `INSERT INTO host_sni_allocations (vpn_profile_id, relay_pair_id, purpose, sni)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(relay_pair_id, purpose) DO UPDATE SET sni = excluded.sni`,
  ).run(args.entryProfileId, args.pairId, args.purpose, args.sni);
}

export function deletePairSniAllocations(db: Database, pairId: number): void {
  db.query("DELETE FROM host_sni_allocations WHERE relay_pair_id = ?").run(pairId);
}

export function countEnabledSni443PairsOnEntry(db: Database, entryProfileId: number): number {
  const row = db
    .query<{ n: number }, [number]>(
      `SELECT COUNT(*) AS n FROM relay_pairs
       WHERE entry_profile_id = ?
         AND apply_status != 'removed'
         AND json_extract(config_json, '$.sni443.enabled') = 1`,
    )
    .get(entryProfileId);
  return row?.n ?? 0;
}

export type HostSni443FrontRow = {
  enabled: boolean;
  https_backend_port: number;
  installed_at: string | null;
  last_error: string | null;
};

export function getHostSni443Front(db: Database, entryProfileId: number): HostSni443FrontRow | null {
  const row = db
    .query<
      { enabled: number; https_backend_port: number; installed_at: string | null; last_error: string | null },
      [number]
    >("SELECT enabled, https_backend_port, installed_at, last_error FROM host_sni443_front WHERE vpn_profile_id = ?")
    .get(entryProfileId);
  if (!row) return null;
  return {
    enabled: row.enabled === 1,
    https_backend_port: row.https_backend_port,
    installed_at: row.installed_at,
    last_error: row.last_error,
  };
}

export function setHostSni443Front(
  db: Database,
  args: {
    entryProfileId: number;
    enabled: boolean;
    httpsBackendPort?: number;
    installedAt?: string | null;
    lastError?: string | null;
  },
): void {
  const port = args.httpsBackendPort ?? 10_443;
  db.query(
    `INSERT INTO host_sni443_front (vpn_profile_id, enabled, https_backend_port, installed_at, last_error)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(vpn_profile_id) DO UPDATE SET
       enabled = excluded.enabled,
       https_backend_port = excluded.https_backend_port,
       installed_at = excluded.installed_at,
       last_error = excluded.last_error`,
  ).run(
    args.entryProfileId,
    args.enabled ? 1 : 0,
    port,
    args.installedAt ?? null,
    args.lastError ?? null,
  );
}

export function listUsedSnisOnEntry(db: Database, entryProfileId: number, exceptPairId?: number): Set<string> {
  const rows = db
    .query<{ sni: string; relay_pair_id: number }, [number]>(
      "SELECT sni, relay_pair_id FROM host_sni_allocations WHERE vpn_profile_id = ?",
    )
    .all(entryProfileId);
  const used = new Set<string>();
  for (const r of rows) {
    if (exceptPairId != null && r.relay_pair_id === exceptPairId) continue;
    used.add(r.sni);
  }
  return used;
}

export function isSniTakenOnEntry(
  db: Database,
  entryProfileId: number,
  sni: string,
  exceptPairId?: number,
): boolean {
  const row = db
    .query<{ relay_pair_id: number }, [number, string]>(
      `SELECT relay_pair_id FROM host_sni_allocations
       WHERE vpn_profile_id = ? AND sni = ? LIMIT 1`,
    )
    .get(entryProfileId, sni);
  if (!row) return false;
  return exceptPairId == null || row.relay_pair_id !== exceptPairId;
}