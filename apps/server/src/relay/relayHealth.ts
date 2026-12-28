import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import {
  buildEntryHealthProbeScript,
  buildExitHealthProbeScript,
  mergeHealthSnapshot,
  parseExitHealthProbeOutput,
} from "./healthProbe";
import { buildRelayRenderContext } from "./relayRenderContext";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import type { RelayHealthSnapshot } from "./types";
import { isRelayPairStopped } from "./relayPairStopGuards";

async function profileConn(db: Database, masterKey: Uint8Array, profileId: number) {
  const p = db
    .query<
      {
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >("SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?")
    .get(profileId)!;
  const credential = await decryptSshCredential(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  return buildProfileSshTarget(endpoint, {
    host: p.host,
    port: p.ssh_port,
    user: p.ssh_user,
    credential,
  });
}

export async function probeRelayPairHealth(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  allowStopped?: boolean;
}): Promise<RelayHealthSnapshot> {
  const row = opts.db
    .query<
      { entry_profile_id: number; exit_profile_id: number; config_json: string; health_json: string | null },
      [number]
    >(
      "SELECT entry_profile_id, exit_profile_id, config_json, health_json FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  if (!opts.allowStopped && isRelayPairStopped(opts.db, opts.relayPairId)) {
    if (row.health_json) {
      return JSON.parse(row.health_json) as RelayHealthSnapshot;
    }
    return {
      backboneActive: null,
      backboneV4Healthy: null,
      backboneV6Healthy: null,
      lastCheckedAt: null,
      detail: "chain stopped",
    };
  }
  const config = JSON.parse(row.config_json) as import("./types").RelayPairConfig;
  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId: opts.relayPairId,
        entryProfileId: row.entry_profile_id,
        exitProfileId: row.exit_profile_id,
        config,
      })
    : undefined;
  const checkedAt = new Date().toISOString();
  const entryTarget = await profileConn(opts.db, opts.masterKey, row.entry_profile_id);
  const exitTarget = await profileConn(opts.db, opts.masterKey, row.exit_profile_id);
  const tiered = usesXrayTieredBackbone(config);
  const entryRes = await execSshWithMgmtTunnelFallback(opts.sshExec, entryTarget, {
    remoteScript: buildEntryHealthProbeScript(renderCtx),
    timeoutMs: 60_000,
  });
  const exitRes = await execSshWithMgmtTunnelFallback(opts.sshExec, exitTarget, {
    remoteScript: buildExitHealthProbeScript({
      entryIpv4: config.entryAddresses.ipv4,
      entryIpv6: config.entryAddresses.ipv6,
      controlPort: config.backbone?.ratholeControlPort ?? 24680,
      xrayTieredBackbone: tiered,
      renderCtx,
    }),
    timeoutMs: 60_000,
  });
  const exitProbe = parseExitHealthProbeOutput(exitRes.stdout);
  const entryDetail = entryRes.stdout
    .split("\n")
    .find((l) => l.startsWith("DETAIL="))
    ?.slice("DETAIL=".length)
    ?? null;
  const snapshot = mergeHealthSnapshot(exitProbe, entryDetail, checkedAt);
  opts.db
    .query(`UPDATE relay_pairs SET health_json = ?, backbone_active = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(JSON.stringify(snapshot), snapshot.backboneActive, opts.relayPairId);
  return snapshot;
}

export function recordRelayBackupRows(
  db: Database,
  relayPairId: number,
  stamp: string,
  sides: { entry?: boolean; exit?: boolean } = { entry: true, exit: true },
): void {
  if (sides.entry) {
    db.query(`INSERT OR IGNORE INTO relay_backups (relay_pair_id, stamp, side) VALUES (?, ?, 'entry')`).run(
      relayPairId,
      stamp,
    );
  }
  if (sides.exit) {
    db.query(`INSERT OR IGNORE INTO relay_backups (relay_pair_id, stamp, side) VALUES (?, ?, 'exit')`).run(
      relayPairId,
      stamp,
    );
  }
}