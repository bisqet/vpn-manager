import type { Database } from "bun:sqlite";
import type { SshExecFn } from "../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import { relayPairConfigSchema } from "./types";
import {
  backboneLinkKey,
  backboneNamespace,
  pairNamespace,
} from "./isolation";
import {
  allocatePortsForPair,
  getProtectedPortsForProfile,
  type PortReassignment,
} from "./portAllocator";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import {
  buildExternallyBusyFromSs,
  findFinalAllocationCollisions,
  formatPortCollisionError,
  parseSsListeningSockets,
  reconcileBusyPorts,
} from "./portProbe";
import { DEFAULT_RATHOLE_SERVICES } from "./defaults";
import type { RelayPairConfig } from "./types";

const SS_LISTEN_SCRIPT = `set -euo pipefail
ss -H -tulnp 2>/dev/null || ss -H -tuln 2>/dev/null || true
`;

export type RelayPairPortsApplyResult = {
  config: RelayPairConfig;
  entryReassignments: PortReassignment[];
  exitReassignments: PortReassignment[];
  allocatedFresh: boolean;
};

function rowsToOwnBoundPorts(
  db: Database,
  pairId: number,
  vpnProfileId: number,
  side: "entry" | "exit",
  bbKey: string,
  bbNs: string,
): Set<string> {
  const rows = db
    .query<{ port: number; protocol: string }, [number, string, number, string, string]>(
      `SELECT port, protocol FROM host_port_allocations
       WHERE vpn_profile_id = ? AND side = ?
         AND (relay_pair_id = ? OR backbone_link_key IN (?, ?))`,
    )
    .all(vpnProfileId, side, pairId, bbKey, bbNs);
  return new Set(rows.map((r) => `${r.protocol}:${r.port}`));
}

async function readSsListeningStdout(
  sshExec: SshExecFn,
  target: ReturnType<typeof buildProfileSshTarget>,
): Promise<string> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: SS_LISTEN_SCRIPT,
    timeoutMs: 60_000,
  });
  return res.stdout;
}

export async function ensureRelayPairPortsOnApply(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  entryProfileId: number;
  exitProfileId: number;
  config: RelayPairConfig;
  sshExec: SshExecFn;
}): Promise<RelayPairPortsApplyResult> {
  const shareBackbone = opts.config.shareBackbone ?? true;
  const bbKey = backboneLinkKey(opts.entryProfileId, opts.exitProfileId);
  const bbNs = backboneNamespace({
    pairId: opts.relayPairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
    shareBackbone,
  });
  const pairNs = pairNamespace(opts.relayPairId);

  const cdn = effectiveCdnFallback(opts.db, opts.config);
  const services = opts.config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const yahoo = services.some((s) => s.name === "yahoo");
  const yahooSlitok = services.some((s) => s.name === "yahoo_slitok");

  const hadAllocated = Boolean(opts.config.allocatedPorts);
  const previousEntryOwn = hadAllocated
    ? rowsToOwnBoundPorts(opts.db, opts.relayPairId, opts.entryProfileId, "entry", bbKey, bbNs)
    : new Set<string>();
  const previousExitOwn = hadAllocated
    ? rowsToOwnBoundPorts(opts.db, opts.relayPairId, opts.exitProfileId, "exit", bbKey, pairNs)
    : new Set<string>();

  const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
    opts.db,
    opts.entryProfileId,
    opts.exitProfileId,
    opts.config,
  );
  allocatePortsForPair(opts.db, {
    pairId: opts.relayPairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
    shareBackbone,
    yahooEnabled: yahoo,
    yahooSlitokEnabled: yahooSlitok,
    cdnFallbackEnabled: Boolean(cdn),
    effectiveBackboneMode,
  });

  const loadProfile = (id: number) =>
    opts.db
      .query<
        {
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
      )
      .get(id)!;

  const entryProfile = loadProfile(opts.entryProfileId);
  const exitProfile = loadProfile(opts.exitProfileId);
  const entryPass = await decryptVpnPassword(
    opts.masterKey,
    entryProfile.ssh_password_ciphertext,
    entryProfile.ssh_password_nonce,
  );
  const exitPass = await decryptVpnPassword(
    opts.masterKey,
    exitProfile.ssh_password_ciphertext,
    exitProfile.ssh_password_nonce,
  );

  const [entryEndpoint, exitEndpoint] = await Promise.all([
    resolveProfileSshEndpoint(opts.db, opts.entryProfileId, {
      host: entryProfile.host,
      port: entryProfile.ssh_port,
    }),
    resolveProfileSshEndpoint(opts.db, opts.exitProfileId, {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
    }),
  ]);

  const entryTarget = buildProfileSshTarget(
    entryEndpoint,
    {
      host: entryProfile.host,
      port: entryProfile.ssh_port,
      user: entryProfile.ssh_user,
      password: entryPass,
    },
    { timeoutMs: 120_000 },
  );
  const exitTarget = buildProfileSshTarget(
    exitEndpoint,
    {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
      user: exitProfile.ssh_user,
      password: exitPass,
    },
    { timeoutMs: 120_000 },
  );

  const [entryStdout, exitStdout] = await Promise.all([
    readSsListeningStdout(opts.sshExec, entryTarget),
    readSsListeningStdout(opts.sshExec, exitTarget),
  ]);

  const entryBusy = buildExternallyBusyFromSs({ stdout: entryStdout, ownBoundPorts: previousEntryOwn });
  const exitBusy = buildExternallyBusyFromSs({ stdout: exitStdout, ownBoundPorts: previousExitOwn });

  const entryReassignments = reconcileBusyPorts(opts.db, {
    pairId: opts.relayPairId,
    side: "entry",
    vpnProfileId: opts.entryProfileId,
    backboneLinkKey: bbKey,
    backboneNamespace: bbNs,
    externallyBusy: entryBusy,
    ownBoundPorts: previousEntryOwn,
  });
  const exitReassignments = reconcileBusyPorts(opts.db, {
    pairId: opts.relayPairId,
    side: "exit",
    vpnProfileId: opts.exitProfileId,
    backboneLinkKey: bbKey,
    backboneNamespace: bbNs,
    externallyBusy: exitBusy,
    ownBoundPorts: previousExitOwn,
  });

  const finalAllocated = allocatePortsForPair(opts.db, {
    pairId: opts.relayPairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
    shareBackbone,
    yahooEnabled: yahoo,
    yahooSlitokEnabled: yahooSlitok,
    cdnFallbackEnabled: Boolean(cdn),
    effectiveBackboneMode,
  });

  const entryProtected = getProtectedPortsForProfile(opts.db, opts.entryProfileId);
  const exitProtected = getProtectedPortsForProfile(opts.db, opts.exitProfileId);
  const entrySockets = parseSsListeningSockets(entryStdout);
  const exitSockets = parseSsListeningSockets(exitStdout);

  const collisions = [
  ...findFinalAllocationCollisions({
    side: "entry",
    protectedTcp: entryProtected.tcp,
    protectedUdp: entryProtected.udp,
    sockets: entrySockets,
    ownBoundPorts: previousEntryOwn,
    allocated: finalAllocated.entry,
  }),
  ...findFinalAllocationCollisions({
    side: "exit",
    protectedTcp: exitProtected.tcp,
    protectedUdp: exitProtected.udp,
    sockets: exitSockets,
    ownBoundPorts: previousExitOwn,
    allocated: finalAllocated.exit,
  }),
  ];
  if (collisions.length > 0) {
    throw new Error(formatPortCollisionError(collisions));
  }

  const persistBody: RelayPairConfig = {
    ...opts.config,
    shareBackbone,
    allocatedPorts: finalAllocated,
  };
  let config: RelayPairConfig;
  if (persistBody.cdnEndpointId != null && persistBody.cdnEndpointId > 0) {
    const { cdnFallback: _strip, ...withoutInlineCdn } = persistBody;
    void _strip;
    config = relayPairConfigSchema.parse(withoutInlineCdn);
  } else {
    config = relayPairConfigSchema.parse(persistBody);
  }

  opts.db
    .query(`UPDATE relay_pairs SET config_json = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(JSON.stringify(config), opts.relayPairId);

  return {
    config,
    entryReassignments,
    exitReassignments,
    allocatedFresh: !hadAllocated,
  };
}