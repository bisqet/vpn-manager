import type { Database } from "bun:sqlite";
import type { RelaySide } from "./isolation";
import {
  findNextFreePort,
  getProtectedPortsForProfile,
  getPurposeSpec,
  loadUsedPortKeys,
  protectedPortsForProtocol,
  type PortProtocol,
  type PortReassignment,
} from "./portAllocator";

/** Non-relay listeners that must never be treated as our own bindings. */
export const KNOWN_FOREIGN_SERVICE_NAMES = new Set([
  "nginx",
  "sshd",
  "bun",
  "node",
  "caddy",
  "apache2",
  "httpd",
  "systemd-resolve",
  "dnsmasq",
]);

export type SsListeningSocket = {
  protocol: PortProtocol;
  port: number;
  localAddr: string;
  processNames: string[];
  pids: number[];
};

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

function netidToProtocol(netid: string): PortProtocol | null {
  if (netid === "tcp" || netid === "tcp6") return "tcp";
  if (netid === "udp" || netid === "udp6") return "udp";
  return null;
}

function stateToProtocol(state: string, fallbackFromLine?: PortProtocol | null): PortProtocol | null {
  if (state === "LISTEN") return "tcp";
  if (state === "UNCONN") return "udp";
  return fallbackFromLine ?? null;
}

type ParsedSsLine = {
  protocol: PortProtocol;
  localAddr: string;
  processNames: string[];
  pids: number[];
};

/** Parse one `ss -H` line (with or without Netid column). */
function parseSsLine(line: string): ParsedSsLine | null {
  const tokens = line.trim().split(/\s+/);
  if (tokens.length < 4) return null;

  let proto: PortProtocol | null = null;
  let localAddr: string | undefined;
  let processChunk = "";

  const t0 = tokens[0]!;
  const t1 = tokens[1]!;

  if (netidToProtocol(t0)) {
    proto = netidToProtocol(t0);
    if (!stateToProtocol(t1)) return null;
    if (tokens.length < 5) return null;
    localAddr = tokens[4];
    processChunk = tokens.slice(6).join(" ");
  } else if (t0 === "LISTEN" || t0 === "UNCONN") {
    proto = stateToProtocol(t0);
    localAddr = tokens[3];
    processChunk = tokens.slice(5).join(" ");
  } else {
    return null;
  }

  if (!proto || !localAddr) return null;
  if (parseLocalAddressPort(localAddr) === null) return null;

  const { processNames, pids } = parseSsProcessChunk(processChunk);
  return { protocol: proto, localAddr, processNames, pids };
}

function parseSsProcessChunk(chunk: string): { processNames: string[]; pids: number[] } {
  const processNames: string[] = [];
  const pids: number[] = [];
  if (!chunk.includes("users:")) {
    return { processNames, pids };
  }
  const nameRe = /"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(chunk)) !== null) {
    processNames.push(m[1]!);
  }
  const pidRe = /pid=(\d+)/g;
  while ((m = pidRe.exec(chunk)) !== null) {
    pids.push(Number.parseInt(m[1]!, 10));
  }
  return { processNames, pids };
}

/** Structured parse of `ss -H -tulnp` / `ss -H -tuln` stdout. */
export function parseSsListeningSockets(stdout: string): SsListeningSocket[] {
  const out: SsListeningSocket[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parseSsLine(line);
    if (!parsed) continue;
    const port = parseLocalAddressPort(parsed.localAddr);
    if (port === null) continue;
    out.push({
      protocol: parsed.protocol,
      port,
      localAddr: parsed.localAddr,
      processNames: parsed.processNames,
      pids: parsed.pids,
    });
  }
  return out;
}

/** Parse `ss -H -tuln` lines into `"tcp:<port>"` / `"udp:<port>"` sets. */
export function parseSsListeningPorts(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const sock of parseSsListeningSockets(stdout)) {
    out.add(`${sock.protocol}:${sock.port}`);
  }
  return out;
}

export function buildExternallyBusyFromSs(opts: {
  stdout: string;
  ownBoundPorts: Set<string>;
}): Set<string> {
  const sockets = parseSsListeningSockets(opts.stdout);
  const portKeys = parseSsListeningPorts(opts.stdout);
  const foreignKeys = new Set<string>();
  for (const s of sockets) {
    const key = `${s.protocol}:${s.port}`;
    if (s.processNames.some((name) => KNOWN_FOREIGN_SERVICE_NAMES.has(name))) {
      foreignKeys.add(key);
    }
  }
  const busy = new Set<string>();
  for (const key of portKeys) {
    if (foreignKeys.has(key)) {
      busy.add(key);
      continue;
    }
    if (!opts.ownBoundPorts.has(key)) {
      busy.add(key);
    }
  }
  return busy;
}

export type PortCollisionDetail = {
  side: RelaySide;
  purpose: string;
  protocol: PortProtocol;
  port: number;
  reason: "protected" | "foreign_process";
  processNames?: string[];
};

export function findFinalAllocationCollisions(opts: {
  side: RelaySide;
  protectedTcp: Set<number>;
  protectedUdp: Set<number>;
  sockets: SsListeningSocket[];
  ownBoundPorts: Set<string>;
  allocated: Record<string, { port: number; protocol: PortProtocol; purpose: string } | undefined>;
}): PortCollisionDetail[] {
  const byKey = new Map<string, SsListeningSocket>();
  for (const s of opts.sockets) {
    byKey.set(`${s.protocol}:${s.port}`, s);
  }
  const collisions: PortCollisionDetail[] = [];
  for (const ref of Object.values(opts.allocated)) {
    if (!ref) continue;
    const protectedSet = ref.protocol === "tcp" ? opts.protectedTcp : opts.protectedUdp;
    if (protectedSet.has(ref.port)) {
      collisions.push({
        side: opts.side,
        purpose: ref.purpose,
        protocol: ref.protocol,
        port: ref.port,
        reason: "protected",
      });
      continue;
    }
    const key = `${ref.protocol}:${ref.port}`;
    const sock = byKey.get(key);
    if (!sock) continue;
    const foreign = sock.processNames.filter((n) => KNOWN_FOREIGN_SERVICE_NAMES.has(n));
    if (foreign.length > 0) {
      collisions.push({
        side: opts.side,
        purpose: ref.purpose,
        protocol: ref.protocol,
        port: ref.port,
        reason: "foreign_process",
        processNames: foreign,
      });
      continue;
    }
    if (!opts.ownBoundPorts.has(key)) {
      const names = sock.processNames.length > 0 ? sock.processNames : ["unknown"];
      collisions.push({
        side: opts.side,
        purpose: ref.purpose,
        protocol: ref.protocol,
        port: ref.port,
        reason: "foreign_process",
        processNames: names,
      });
    }
  }
  return collisions;
}

export function formatPortCollisionError(collisions: PortCollisionDetail[]): string {
  const lines = collisions.map((c) => {
    if (c.reason === "protected") {
      return `${c.side} ${c.purpose} ${c.protocol}:${c.port} is a protected/reserved port`;
    }
    const who = (c.processNames ?? ["unknown"]).join(", ");
    return `${c.side} ${c.purpose} ${c.protocol}:${c.port} is held by ${who}`;
  });
  return `relay apply port preflight failed — re-run Apply after resolving listeners:\n${lines.join("\n")}`;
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

function rowNeedsReassign(
  protocol: PortProtocol,
  port: number,
  busy: Set<string>,
  protectedProfile: ReturnType<typeof getProtectedPortsForProfile>,
): boolean {
  const key = `${protocol}:${port}`;
  if (busy.has(key)) return true;
  return protectedPortsForProtocol(protectedProfile, protocol).has(port);
}

/** Reassign allocated ports that conflict with live listeners (minus our own bindings). */
export function reconcileBusyPorts(db: Database, input: ReconcileBusyPortsInput): PortReassignment[] {
  const own = input.ownBoundPorts ?? new Set<string>();
  const busy = new Set<string>();
  for (const key of input.externallyBusy) {
    if (!own.has(key)) busy.add(key);
  }

  const protectedProfile = getProtectedPortsForProfile(db, input.vpnProfileId);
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
      if (/^cdn_pair/.test(row.purpose)) continue;
      const key = `${row.protocol}:${row.port}`;
      if (!rowNeedsReassign(row.protocol, row.port, busy, protectedProfile)) continue;
      const spec = getPurposeSpec(row.purpose);
      if (!spec) continue;
      const freshUsed = loadUsedPortKeys(db, input.vpnProfileId);
      const next = findNextFreePort({
        vpnProfileId: input.vpnProfileId,
        protocol: row.protocol,
        basePort: spec.basePort,
        protectedPorts: protectedProfile,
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