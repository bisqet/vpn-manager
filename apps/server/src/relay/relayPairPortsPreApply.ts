import type { Database } from "bun:sqlite";
import type { SshExecFn } from "../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../vpn/sshCredential";
import { effectiveCdnFallback } from "../cdnEndpoints/effective";
import { relayPairConfigSchema } from "./types";
import {
  backboneLinkKey,
  backboneNamespace,
  resolveIsolatedPaths,
  type IsolatedPaths,
} from "./isolation";
import {
  allocatePortsForPair,
  getProtectedPortsForProfile,
  type PortReassignment,
} from "./portAllocator";
import { loadEntryHopWantsEarlyTermination } from "./chainRoutingCompile";
import { resolvePairEffectiveBackboneMode } from "./resolvePairBackboneMode";
import {
  allocationPurposeByPortKey,
  buildExternallyBusyFromSs,
  buildOwnedForeignListenersMap,
  findFinalAllocationCollisions,
  formatPortCollisionError,
  parseExitPortProbeStdout,
  parseSsListeningSockets,
  reconcileBusyPorts,
  SS_LISTEN_PROBE_SCRIPT,
} from "./portProbe";
import { DEFAULT_RATHOLE_SERVICES } from "./defaults";
import type { RelayPairConfig } from "./types";
import {
  conversionReusesLegacyTier2Vhost,
  LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS,
} from "./legacyConversion/tier2Reuse";

function shellSingleQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

function renderTier2NginxListenOwnershipFromConfFiles(confPaths: readonly string[]): string {
  if (confPaths.length === 0) return "";
  const quoted = confPaths.map((p) => shellSingleQuote(p)).join(" ");
  return `
for tier2_conf in ${quoted}; do
  if [ -f "$tier2_conf" ]; then
    while IFS= read -r line; do
      case "$line" in
        *listen*)
          rest="\${line#*listen}"
          rest="\${rest#[[:space:]]}"
          if [ "\${rest#[[]}" != "$rest" ]; then
            rest="\${rest#[[]}"
            rest="\${rest#::]}"
            rest="\${rest#[[:space:]]}"
          fi
          port="\${rest%%[[:space:]]*}"
          port="\${port%;*}"
          if [ -n "$port" ] && [ "$port" -eq "$port" ] 2>/dev/null; then
            echo "OWN_TIER2_NGINX_PORT=$port"
          fi
          ;;
      esac
    done < "$tier2_conf"
  fi
done
`;
}

/** `ss` listing; optional exit ownership markers when the pair already has allocations. */
export function renderExitPortProbeScript(
  paths: IsolatedPaths,
  includeOwnershipEvidence: boolean,
  opts?: { legacyConversionTier2Reuse?: boolean },
): string {
  const tier2Conf = shellSingleQuote(paths.nginxBackboneTier2Conf);
  const caddyUnit = shellSingleQuote(paths.systemd.sidecarSelfsteal);
  const legacyTier2 = opts?.legacyConversionTier2Reuse === true;
  const ownershipBlock = includeOwnershipEvidence
    ? `
if pid="$(systemctl show -p MainPID --value ${caddyUnit} 2>/dev/null || true)"; then
  if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null; then
    echo "OWN_CADDY_PID=$pid"
  fi
fi
${legacyTier2 ? renderTier2NginxListenOwnershipFromConfFiles(LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS) : ""}
if [ -f ${tier2Conf} ]; then
  while IFS= read -r line; do
    case "$line" in
      *listen*)
        rest="\${line#*listen}"
        rest="\${rest#[[:space:]]}"
        if [ "\${rest#[[]}" != "$rest" ]; then
          rest="\${rest#[[]}"
          rest="\${rest#::]}"
          rest="\${rest#[[:space:]]}"
        fi
        port="\${rest%%[[:space:]]*}"
        port="\${port%;*}"
        if [ -n "$port" ] && [ "$port" -eq "$port" ] 2>/dev/null; then
          echo "OWN_TIER2_NGINX_PORT=$port"
        fi
        ;;
    esac
  done < ${tier2Conf}
fi
`
    : "";
  return `${SS_LISTEN_PROBE_SCRIPT}
${ownershipBlock}`;
}

const SS_LISTEN_SCRIPT = renderExitPortProbeScript(
  resolveIsolatedPaths(0, "exit", "bb-0-0"),
  false,
);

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
  remoteScript: string,
): Promise<string> {
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript,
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
  const cdn = effectiveCdnFallback(opts.db, opts.config);
  const services = opts.config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const yahoo = services.some((s) => s.name === "yahoo");
  const yahooSlitok = services.some((s) => s.name === "yahoo_slitok");

  const hadAllocated = Boolean(opts.config.allocatedPorts);
  const previousEntryOwn = hadAllocated
    ? rowsToOwnBoundPorts(opts.db, opts.relayPairId, opts.entryProfileId, "entry", bbKey, bbNs)
    : new Set<string>();
  const previousExitOwn = hadAllocated
    ? rowsToOwnBoundPorts(opts.db, opts.relayPairId, opts.exitProfileId, "exit", bbKey, bbNs)
    : new Set<string>();
  const exitIsolatedPaths = resolveIsolatedPaths(opts.relayPairId, "exit", bbNs);
  const exitProbeScript = renderExitPortProbeScript(exitIsolatedPaths, hadAllocated, {
    legacyConversionTier2Reuse: conversionReusesLegacyTier2Vhost(opts.config),
  });
  const previousExitAllocated = opts.config.allocatedPorts?.exit;

  const effectiveBackboneMode = resolvePairEffectiveBackboneMode(
    opts.db,
    opts.entryProfileId,
    opts.exitProfileId,
    opts.config,
  );
  const chainGatewayPorts = loadEntryHopWantsEarlyTermination(opts.db, opts.relayPairId);
  allocatePortsForPair(opts.db, {
    pairId: opts.relayPairId,
    entryProfileId: opts.entryProfileId,
    exitProfileId: opts.exitProfileId,
    shareBackbone,
    yahooEnabled: yahoo,
    yahooSlitokEnabled: yahooSlitok,
    cdnFallbackEnabled: Boolean(cdn),
    effectiveBackboneMode,
    chainGatewayPorts,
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
  const entryCred = await decryptSshCredential(
    opts.masterKey,
    entryProfile.ssh_password_ciphertext,
    entryProfile.ssh_password_nonce,
  );
  const exitCred = await decryptSshCredential(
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
      credential: entryCred,
    },
    { timeoutMs: 120_000 },
  );
  const exitTarget = buildProfileSshTarget(
    exitEndpoint,
    {
      host: exitProfile.host,
      port: exitProfile.ssh_port,
      user: exitProfile.ssh_user,
      credential: exitCred,
    },
    { timeoutMs: 120_000 },
  );

  const [entryStdout, exitStdoutRaw] = await Promise.all([
    readSsListeningStdout(opts.sshExec, entryTarget, SS_LISTEN_SCRIPT),
    readSsListeningStdout(opts.sshExec, exitTarget, exitProbeScript),
  ]);
  const exitParsed = parseExitPortProbeStdout(exitStdoutRaw);
  const exitStdout = exitParsed.ssStdout;
  const ownedForeignListeners =
    hadAllocated && previousExitAllocated
      ? buildOwnedForeignListenersMap(previousExitAllocated, previousExitOwn, {
          caddyMainPid: exitParsed.caddyMainPid,
          tier2NginxPorts: exitParsed.tier2NginxPorts,
        })
      : new Map();
  const exitPurposeByKey = previousExitAllocated
    ? allocationPurposeByPortKey(previousExitAllocated)
    : new Map();

  const entryBusy = buildExternallyBusyFromSs({ stdout: entryStdout, ownBoundPorts: previousEntryOwn });
  const exitBusy = buildExternallyBusyFromSs({
    stdout: exitStdout,
    ownBoundPorts: previousExitOwn,
    ownedForeignListeners,
    allocationPurposeByKey: exitPurposeByKey,
  });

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
    chainGatewayPorts,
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
    ownedForeignListeners,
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