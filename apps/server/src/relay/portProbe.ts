import type { Database } from "bun:sqlite";
import type { RelaySide } from "./isolation";
import {
  findNextFreePort,
  getProtectedPortsForProfile,
  getPurposeSpec,
  loadUsedPortKeys,
  type PortProtocol,
  type PortReassignment,
} from "./portAllocator";

/** Parse `ss -H -tuln` lines into `"tcp:<port>"` / `"udp:<port>"` sets. */
export function parseSsListeningPorts(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const proto: PortProtocol | null = line.startsWith("UNCONN") ? "udp" : line.startsWith("LISTEN") ? "tcp" : null;
    if (!proto) continue;
    const tokens = line.split(/\s+/);
    const localAddr = tokens[3];
    if (!localAddr) continue;
    const port = parseLocalAddressPort(localAddr);
    if (port !== null) {
      out.add(`${proto}:${port}`);
    }
  }
  return out;
}

function parseLocalAddressPort(local: string): number | null {
  if (local.startsWith("[")) {
    const end = local.indexOf("]:");
    if (end === -1) return null;
    const port = Number.parseInt(local.slice(end + 2), 10);
    return Number.isFinite(port) ? port : null;
  }
  const colon = local.lastIndexOf(":");
  if (colon === -1) return null;
  const port = Number.parseInt(local.slice(colon + 1), 10);
  return Number.isFinite(port) ? port : null;
}

export type ReconcileBusyPortsInput = {
  pairId: number;
  side: RelaySide;
  vpnProfileId: number;
  backboneLinkKey: string;
  backboneNamespace: string;
  externallyBusy: Set<string>;
  ownBoundPorts?: Set<string>;
};

/** Reassign allocated ports that conflict with live listeners (minus our own bindings). */
export function reconcileBusyPorts(db: Database, input: ReconcileBusyPortsInput): PortReassignment[] {
  const own = input.ownBoundPorts ?? new Set<string>();
  const busy = new Set<string>();
  for (const key of input.externallyBusy) {
    if (!own.has(key)) busy.add(key);
  }

  const protectedPorts = getProtectedPortsForProfile(db, input.vpnProfileId);
  const usedKeys = loadUsedPortKeys(db, input.vpnProfileId);
  const reassignments: PortReassignment[] = [];

  const rows = db
    .query<
      {
        id: number;
        port: number;
        protocol: PortProtocol;
        purpose: string;
      },
      [number, string, number, string, string]
    >(
      `SELECT id, port, protocol, purpose FROM host_port_allocations
       WHERE vpn_profile_id = ? AND side = ?
         AND (
           relay_pair_id = ?
           OR backbone_link_key = ?
           OR backbone_link_key = ?
         )`,
    )
    .all(
      input.vpnProfileId,
      input.side,
      input.pairId,
      input.backboneLinkKey,
      input.backboneNamespace,
    );

  const tx = db.transaction(() => {
    for (const row of rows) {
      const key = `${row.protocol}:${row.port}`;
      if (!busy.has(key)) continue;
      const spec = getPurposeSpec(row.purpose);
      if (!spec) continue;
      const freshUsed = loadUsedPortKeys(db, input.vpnProfileId);
      const next = findNextFreePort({
        vpnProfileId: input.vpnProfileId,
        protocol: row.protocol,
        basePort: spec.basePort,
        protectedPorts,
        usedKeys: freshUsed,
        externallyBusy: busy,
        excludePort: row.port,
      });
      if (next === row.port) continue;
      db.query(`UPDATE host_port_allocations SET port = ? WHERE id = ?`).run(next, row.id);
      busy.delete(key);
      busy.add(`${row.protocol}:${next}`);
      freshUsed.delete(`${row.protocol}:${row.port}`);
      freshUsed.add(`${row.protocol}:${next}`);
      reassignments.push({
        purpose: row.purpose,
        protocol: row.protocol,
        oldPort: row.port,
        newPort: next,
      });
    }
  });
  tx();

  return reassignments;
}