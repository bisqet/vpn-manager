import type { Database } from "bun:sqlite";
import type { RelaySide } from "./isolation";
import {
  allocatePortForPurpose,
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

/** Listening TCP + UDP sockets (`-tlnp` / `-ulnp`); avoids huge combined `ss -tulnp` on busy hosts. */
export const SS_LISTEN_PROBE_SCRIPT = `set -euo pipefail
ss -H -tlnp 2>/dev/null || ss -H -tln 2>/dev/null || true
ss -H -ulnp 2>/dev/null || ss -H -uln 2>/dev/null || true
`;

/** Parse `ss -H -tuln` lines into `"tcp:<port>"` / `"udp:<port>"` sets. */
export function parseSsListeningPorts(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const sock of parseSsListeningSockets(stdout)) {
    out.add(`${sock.protocol}:${sock.port}`);
  }
  return out;
}

export type OwnedForeignListenerRule =
  | { kind: "selfsteal_caddy"; caddyPid: number }
  | { kind: "bb_tier2_xhttp_tls" };

export type ParsedExitPortProbeEvidence = {
  ssStdout: string;
  caddyMainPid?: number;
  tier2NginxPorts: Set<number>;
};

const OWN_CADDY_PID_RE = /^OWN_CADDY_PID=(\d+)\s*$/;
const OWN_TIER2_NGINX_PORT_RE = /^OWN_TIER2_NGINX_PORT=(\d+)\s*$/;

/** Split `ss` lines from exit port probe ownership markers. */
export function parseExitPortProbeStdout(stdout: string): ParsedExitPortProbeEvidence {
  const ssLines: string[] = [];
  let caddyMainPid: number | undefined;
  const tier2NginxPorts = new Set<number>();
  for (const raw of stdout.split("\n")) {
    const line = raw.trimEnd();
    if (!line) continue;
    const caddy = line.match(OWN_CADDY_PID_RE);
    if (caddy) {
      const pid = Number.parseInt(caddy[1]!, 10);
      if (pid > 0) caddyMainPid = pid;
      continue;
    }
    const tier2 = line.match(OWN_TIER2_NGINX_PORT_RE);
    if (tier2) {
      tier2NginxPorts.add(Number.parseInt(tier2[1]!, 10));
      continue;
    }
    ssLines.push(line);
  }
  return { ssStdout: ssLines.join("\n"), caddyMainPid, tier2NginxPorts };
}

export function groupSsListeningSocketsByKey(
  sockets: SsListeningSocket[],
): Map<string, SsListeningSocket[]> {
  const grouped = new Map<string, SsListeningSocket[]>();
  for (const s of sockets) {
    const key = `${s.protocol}:${s.port}`;
    const list = grouped.get(key) ?? [];
    list.push(s);
    grouped.set(key, list);
  }
  return grouped;
}

export function isOwnedForeignListenerAllowed(
  key: string,
  socks: SsListeningSocket[],
  ownBoundPorts: Set<string>,
  rule: OwnedForeignListenerRule | undefined,
  allocationPurpose: string,
): boolean {
  if (!ownBoundPorts.has(key) || !rule || socks.length === 0) return false;
  if (rule.kind === "selfsteal_caddy") {
    if (allocationPurpose !== "selfsteal_caddy") return false;
    for (const s of socks) {
      if (s.processNames.length === 0) return false;
      if (!s.processNames.every((n) => n === "caddy")) return false;
      if (!s.pids.includes(rule.caddyPid)) return false;
    }
    return true;
  }
  if (rule.kind === "bb_tier2_xhttp_tls") {
    if (allocationPurpose !== "bb_tier2_xhttp_tls") return false;
    const port = Number.parseInt(key.split(":")[1] ?? "", 10);
    if (!Number.isFinite(port)) return false;
    for (const s of socks) {
      if (s.processNames.length === 0) return false;
      if (!s.processNames.every((n) => n === "nginx")) return false;
    }
    return true;
  }
  return false;
}

export function buildOwnedForeignListenersMap(
  allocated: Record<string, { port: number; protocol: PortProtocol; purpose: string } | undefined>,
  ownBoundPorts: Set<string>,
  evidence: { caddyMainPid?: number; tier2NginxPorts: Set<number> },
): Map<string, OwnedForeignListenerRule> {
  const map = new Map<string, OwnedForeignListenerRule>();
  const caddy = allocated.selfsteal_caddy;
  if (
    caddy &&
    evidence.caddyMainPid &&
    ownBoundPorts.has(`${caddy.protocol}:${caddy.port}`)
  ) {
    map.set(`${caddy.protocol}:${caddy.port}`, {
      kind: "selfsteal_caddy",
      caddyPid: evidence.caddyMainPid,
    });
  }
  const tier2 = allocated.bb_tier2_xhttp_tls;
  if (
    tier2 &&
    evidence.tier2NginxPorts.has(tier2.port) &&
    ownBoundPorts.has(`${tier2.protocol}:${tier2.port}`)
  ) {
    map.set(`${tier2.protocol}:${tier2.port}`, { kind: "bb_tier2_xhttp_tls" });
  }
  return map;
}

export function allocationPurposeByPortKey(
  allocated: Record<string, { port: number; protocol: PortProtocol; purpose: string } | undefined>,
): Map<string, string> {
  const m = new Map<string, string>();
  for (const ref of Object.values(allocated)) {
    if (ref) m.set(`${ref.protocol}:${ref.port}`, ref.purpose);
  }
  return m;
}

export function buildExternallyBusyFromSs(opts: {
  stdout: string;
  ownBoundPorts: Set<string>;
  ownedForeignListeners?: Map<string, OwnedForeignListenerRule>;
  allocationPurposeByKey?: Map<string, string>;
}): Set<string> {
  const sockets = parseSsListeningSockets(opts.stdout);
  const portKeys = parseSsListeningPorts(opts.stdout);
  const grouped = groupSsListeningSocketsByKey(sockets);
  const busy = new Set<string>();
  for (const key of portKeys) {
    const socks = grouped.get(key) ?? [];
    const purpose = opts.allocationPurposeByKey?.get(key) ?? "";
    if (
      isOwnedForeignListenerAllowed(
        key,
        socks,
        opts.ownBoundPorts,
        opts.ownedForeignListeners?.get(key),
        purpose,
      )
    ) {
      continue;
    }
    const hasForeign = socks.some((s) =>
      s.processNames.some((name) => KNOWN_FOREIGN_SERVICE_NAMES.has(name)),
    );
    if (hasForeign) {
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
  ownedForeignListeners?: Map<string, OwnedForeignListenerRule>;
  allocated: Record<string, { port: number; protocol: PortProtocol; purpose: string } | undefined>;
}): PortCollisionDetail[] {
  const grouped = groupSsListeningSocketsByKey(opts.sockets);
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
    const socks = grouped.get(key);
    if (!socks || socks.length === 0) continue;
    if (
      isOwnedForeignListenerAllowed(
        key,
        socks,
        opts.ownBoundPorts,
        opts.ownedForeignListeners?.get(key),
        ref.purpose,
      )
    ) {
      continue;
    }
    const allNames = socks.flatMap((s) => s.processNames);
    const foreign = [...new Set(allNames.filter((n) => KNOWN_FOREIGN_SERVICE_NAMES.has(n)))];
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
      const names = allNames.length > 0 ? [...new Set(allNames)] : ["unknown"];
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
    const who = [...new Set(c.processNames ?? ["unknown"])].join(", ");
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
      const next = allocatePortForPurpose(
        spec,
        input.vpnProfileId,
        protectedProfile,
        freshUsed,
        busy,
        row.port,
      );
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