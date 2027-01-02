import type { Database } from "bun:sqlite";
import type { SshExecFn } from "../../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import { buildRelayRenderContext } from "../relayRenderContext";
import { relayPairConfigSchema } from "../types";
import type { RelayPairConfig } from "../types";
import { SNI443_DEFAULT_HTTPS_BACKEND_PORT, SNI443_HTTPS_PROXY_HOP_PORT } from "./constants";
import {
  countEnabledSni443PairsOnEntry,
  getHostSni443Front,
  listHostSniAllocations,
  setHostSni443Front,
} from "./hostSni443Db";
import { withHostSni443MutationLock } from "./hostLock";
import {
  renderStreamFrontConf,
  buildStreamFrontRoutesFromHost,
  websiteSnisExcludingRoutes,
} from "./renderStreamFront";
import { probeDestFromExitHost } from "./destProbe";
import { sha256Hex } from "../../vpn/sshSftp";
import { SNI443_STREAM_CONF } from "./constants";
import { renderSni443HostApplyScript } from "./sni443Apply";
import {
  computeSni443FrontApplyFingerprint,
  SNI443_FRONT_RUNTIME_STAMP_PATH,
} from "./sni443RuntimeStamp";
import {
  ensureSni443Allocations,
  syncConfigAllocatedFromDb,
  assertSni443EnableAllowed,
} from "./sniAllocator";
import { collectWebsiteServerNamesFromNginxT, mergeReservedWebsiteNames } from "./websiteNames";
import { isReservedSni443MapKey } from "./sni443PurposeSnis";
import {
  clearSni443SingboxListenPorts,
  ensureSni443SingboxListenPorts,
  stripSni443ListenPortsFromAllocated,
} from "./sni443ListenPorts";

export type Sni443ReconcileResult =
  | { ok: true }
  | { ok: false; error: string; degraded: true };

export async function ensureSni443ForPairApply(
  db: Database,
  args: {
    pairId: number;
    entryProfileId: number;
    exitProfileId: number;
    config: RelayPairConfig;
    masterKey?: Uint8Array;
    sshExec?: SshExecFn;
  },
): Promise<{ config: RelayPairConfig; warnings: string[] }> {
  let config = args.config;
  if (!config.sni443?.enabled) {
    clearSni443SingboxListenPorts(db, args.pairId);
    config = stripSni443ListenPortsFromAllocated(config);
    return { config, warnings: [] };
  }
  assertSni443EnableAllowed(config);
  const probeDestReachable =
    args.masterKey && args.sshExec
      ? (sni: string) =>
          probeDestFromExitHost({
            db,
            masterKey: args.masterKey!,
            exitProfileId: args.exitProfileId,
            sshExec: args.sshExec!,
            sni,
          })
      : undefined;
  const reservedWebsiteNames = new Set<string>();
  if (args.sshExec && args.masterKey) {
    const profile = db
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
        `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
         FROM vpn_profiles WHERE id = ?`,
      )
      .get(args.entryProfileId);
    if (profile?.ssh_password_ciphertext && profile.ssh_password_nonce) {
      try {
        const endpoint = await resolveProfileSshEndpoint(db, args.entryProfileId, {
          host: profile.host,
          port: profile.ssh_port,
        });
        const credential = await decryptSshCredential(
          args.masterKey,
          profile.ssh_password_ciphertext,
          profile.ssh_password_nonce,
        );
        const target = buildProfileSshTarget(endpoint, {
          host: profile.host,
          port: profile.ssh_port,
          user: profile.ssh_user,
          credential,
        });
        const probe = await execSshWithMgmtTunnelFallback(args.sshExec, target, {
          remoteScript: "nginx -T 2>/dev/null || true",
          timeoutMs: 60_000,
        });
        for (const n of collectWebsiteServerNamesFromNginxT(probe.stdout)) {
          reservedWebsiteNames.add(n);
        }
      } catch {
        //
      }
    }
  }
  mergeReservedWebsiteNames(reservedWebsiteNames);

  const { allocated, warnings } = await ensureSni443Allocations(db, {
    pairId: args.pairId,
    entryProfileId: args.entryProfileId,
    config,
    stable: true,
    probeDestReachable,
    reservedWebsiteNames,
  });
  config = syncConfigAllocatedFromDb(db, args.pairId, {
    ...config,
    sni443: { ...config.sni443, enabled: true, allocated },
  });
  config = ensureSni443SingboxListenPorts(db, {
    pairId: args.pairId,
    entryProfileId: args.entryProfileId,
    exitProfileId: args.exitProfileId,
    config,
    allocatedSnis: allocated,
  });
  relayPairConfigSchema.parse(config);
  return { config, warnings };
}

export async function reconcileEntryHostSni443Front(opts: {
  db: Database;
  masterKey: Uint8Array;
  entryProfileId: number;
  sshExec: SshExecFn;
  stamp: string;
  /** When disabling the last pair, pass true to tear down the front. */
  forceDisable?: boolean;
  /** Pair ids to include in the stream front even when stopped_at is set (e.g. start/apply in flight). */
  forceActiveInFrontPairIds?: number[];
}): Promise<Sni443ReconcileResult> {
  return withHostSni443MutationLock(opts.entryProfileId, async () => {
    const enabledPairs = countEnabledSni443PairsOnEntry(opts.db, opts.entryProfileId);
    const shouldEnable = !opts.forceDisable && enabledPairs > 0;
    const front = getHostSni443Front(opts.db, opts.entryProfileId);
    const backendPort = front?.https_backend_port ?? SNI443_DEFAULT_HTTPS_BACKEND_PORT;

    if (!shouldEnable && !front?.enabled) {
      return { ok: true };
    }

    const profile = opts.db
      .query<
        {
          label: string | null;
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        `SELECT label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
         FROM vpn_profiles WHERE id = ?`,
      )
      .get(opts.entryProfileId);
    if (!profile?.ssh_password_ciphertext || !profile.ssh_password_nonce) {
      return { ok: false, error: "entry profile SSH not configured", degraded: true };
    }

    const forceIds = opts.forceActiveInFrontPairIds?.length
      ? new Set(opts.forceActiveInFrontPairIds)
      : undefined;
    const rows = listHostSniAllocations(opts.db, opts.entryProfileId, {
      forceActiveInFrontPairIds: forceIds,
    });
    const websiteSnis = new Set<string>();
    const allocationsByPair = new Map<number, Record<string, string>>();
    const includeByPair = new Map<number, boolean>();
    for (const row of rows) {
      const m = allocationsByPair.get(row.pairId) ?? {};
      m[row.purpose] = row.sni;
      allocationsByPair.set(row.pairId, m);
      includeByPair.set(row.pairId, row.includeInFront);
    }

    const routeInputs: Parameters<typeof buildStreamFrontRoutesFromHost>[0] = [];
    for (const [pairId, allocations] of allocationsByPair) {
      const pairRow = opts.db
        .query<{ config_json: string; exit_profile_id: number }, [number]>(
          "SELECT config_json, exit_profile_id FROM relay_pairs WHERE id = ?",
        )
        .get(pairId);
      if (!pairRow) continue;
      const config = relayPairConfigSchema.parse(JSON.parse(pairRow.config_json));
      if (config.exitAddresses.tlsName) {
        try {
          websiteSnis.add(config.exitAddresses.tlsName.trim().toLowerCase());
        } catch {
          //
        }
      }
      const ctx = config.allocatedPorts
        ? buildRelayRenderContext({
            pairId,
            entryProfileId: opts.entryProfileId,
            exitProfileId: pairRow.exit_profile_id,
            config,
          })
        : undefined;
      routeInputs.push({
        pairId,
        config,
        allocations,
        includeInFront: Boolean(includeByPair.get(pairId) && config.sni443?.enabled),
        ctx,
      });
    }

    const routes = buildStreamFrontRoutesFromHost(routeInputs, opts.db);

    const endpoint = await resolveProfileSshEndpoint(opts.db, opts.entryProfileId, {
      host: profile.host,
      port: profile.ssh_port,
    });
    const credential = await decryptSshCredential(
      opts.masterKey,
      profile.ssh_password_ciphertext,
      profile.ssh_password_nonce,
    );
    const target = buildProfileSshTarget(endpoint, {
      host: profile.host,
      port: profile.ssh_port,
      user: profile.ssh_user,
      credential,
    });

    let nginxT = "";
    try {
      const probe = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
        remoteScript: "nginx -T 2>/dev/null || true",
        timeoutMs: 60_000,
      });
      nginxT = probe.stdout;
      for (const n of collectWebsiteServerNamesFromNginxT(nginxT)) {
        if (!isReservedSni443MapKey(n)) websiteSnis.add(n);
      }
    } catch {
      // best-effort reserved list
    }
    mergeReservedWebsiteNames(websiteSnis);

    const websiteForFront = websiteSnisExcludingRoutes([...websiteSnis], routes);
    const streamConf = shouldEnable
      ? renderStreamFrontConf({
          websiteSnis: websiteForFront,
          httpsBackendPort: backendPort,
          routes,
        })
      : "";

    const localBackendPortsForVerify = shouldEnable ? [SNI443_HTTPS_PROXY_HOP_PORT] : [];

    const fingerprint = computeSni443FrontApplyFingerprint({
      streamConf,
      httpsBackendPort: backendPort,
      disableFront: !shouldEnable,
    });

    const stampPathQ = `'${SNI443_FRONT_RUNTIME_STAMP_PATH.replace(/'/g, "'\\''")}'`;
    const stampProbe = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: `if [ -f ${stampPathQ} ]; then cat ${stampPathQ}; fi`,
      timeoutMs: 30_000,
    });
    const remoteStamp = stampProbe.stdout.trim();
    if (!remoteStamp && shouldEnable && streamConf) {
      const streamPathQ = `'${SNI443_STREAM_CONF.replace(/'/g, "'\\''")}'`;
      const streamDigest = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
        remoteScript: `if [ -f ${streamPathQ} ]; then sha256sum ${streamPathQ} | awk '{print $1}'; fi`,
        timeoutMs: 30_000,
      });
      const onDiskSha = streamDigest.stdout.trim();
      if (onDiskSha && onDiskSha === sha256Hex(streamConf)) {
        await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
          remoteScript: `mkdir -p '/var/lib/vpn-manager-relay'
printf '%s\\n' '${fingerprint.replace(/'/g, "'\\''")}' > '${SNI443_FRONT_RUNTIME_STAMP_PATH.replace(/'/g, "'\\''")}'`,
          timeoutMs: 30_000,
        });
        setHostSni443Front(opts.db, {
          entryProfileId: opts.entryProfileId,
          enabled: shouldEnable,
          httpsBackendPort: backendPort,
          installedAt: front?.installed_at ?? new Date().toISOString(),
          lastError: null,
        });
        return { ok: true };
      }
    }
    if (remoteStamp === fingerprint) {
      setHostSni443Front(opts.db, {
        entryProfileId: opts.entryProfileId,
        enabled: shouldEnable,
        httpsBackendPort: backendPort,
        installedAt: shouldEnable ? front?.installed_at ?? new Date().toISOString() : null,
        lastError: null,
      });
      return { ok: true };
    }

    const script = `${renderSni443HostApplyScript({
      streamConf,
      httpsBackendPort: backendPort,
      disableFront: !shouldEnable,
      websiteSnisForVerify: websiteForFront.slice(0, 3),
      routesForVerify: shouldEnable
        ? routes.map((r) => ({ sni: r.sni, upstreamName: r.upstreamName }))
        : [],
      localBackendPortsForVerify,
      stamp: opts.stamp,
    })}
mkdir -p '/var/lib/vpn-manager-relay'
printf '%s\\n' '${fingerprint.replace(/'/g, "'\\''")}' > '${SNI443_FRONT_RUNTIME_STAMP_PATH.replace(/'/g, "'\\''")}'
`;

    const run = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: script,
      timeoutMs: 300_000,
    });
    if (run.code !== 0) {
      const err = (run.stderr || run.stdout || "sni443 reconcile failed").trim();
      setHostSni443Front(opts.db, {
        entryProfileId: opts.entryProfileId,
        enabled: front?.enabled ?? false,
        httpsBackendPort: backendPort,
        installedAt: front?.installed_at ?? null,
        lastError: err,
      });
      return { ok: false, error: err, degraded: true };
    }

    setHostSni443Front(opts.db, {
      entryProfileId: opts.entryProfileId,
      enabled: shouldEnable,
      httpsBackendPort: backendPort,
      installedAt: shouldEnable ? new Date().toISOString() : null,
      lastError: null,
    });
    return { ok: true };
  });
}