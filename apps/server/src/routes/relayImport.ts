import type { Database } from "bun:sqlite";
import { decryptVpnPassword } from "../crypto/vpnSecret";
import { resolveProfileSshEndpoint } from "../vpn/mgmtTunnelTransport";
import { diffFileMaps } from "../relay/fileDiff";
import { redactRelayDiffPath } from "../relay/relayDiffRedact";
import { buildRelayDesiredState } from "../relay/relayDesiredState";
import { exitActiveStackDriftPaths, filterChangedFiles } from "../relay/relayApplyPaths";
import {
  LIVE_IMPORT_DOCKER_PROBE_SCRIPT,
  parseDockerProbeJson,
  type DockerProbeResult,
} from "../relay/liveImportDockerProbe";
import {
  applyRatholeServiceOrder,
  detectSidecarAdoptionsFromDockerProbe,
  detectSidecarAdoptionsFromImportFiles,
  mergeConfigAdoption,
} from "../relay/liveImportMerge";
import { ENTRY_IMPORT_PATHS, EXIT_IMPORT_PATHS, renderedPathLists } from "../relay/liveImportPaths";
import {
  buildAdoptionFromLiveFiles,
  mergeImportedSecrets,
  panelAdoptionFromDockerProbe,
  enrichSubsUserTrafficFromPanel,
  panelClientsFromDockerProbe,
  parseSecretsFromEntryFiles,
  parseSecretsFromExitFiles,
  parseSubsUsersJson,
  secretsFromDockerProbe,
  subscriberPanelEmailsByTokenFromSubsRaw,
} from "../relay/liveImportParse";
import { fetchRemoteFiles } from "../relay/relayRemote";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../relay/renderRelayBundle";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { adoptionSummaryForApi } from "../relay/relayDto";
import type { RelayAdoptionPublicSummary } from "../relay/relayDto";
import type { RelayPairConfig, RelayPairSecrets } from "../relay/types";
import type { SshExecFn } from "../vpn/sshExec";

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
  const password = await decryptVpnPassword(masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(db, profileId, { host: p.host, port: p.ssh_port });
  return { host: endpoint.host, port: endpoint.port, user: p.ssh_user, password };
}

async function fetchDockerProbe(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; password: string },
) {
  const res = await sshExec({
    ...conn,
    remoteScript: LIVE_IMPORT_DOCKER_PROBE_SCRIPT,
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  return parseDockerProbeJson(res.stdout);
}

export async function relayDryRunDiff(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
}) {
  const row = opts.db
    .query<
      {
        config_json: string;
        secrets_ciphertext: Uint8Array;
        secrets_nonce: Uint8Array;
        entry_profile_id: number;
        exit_profile_id: number;
      },
      [number]
    >("SELECT * FROM relay_pairs WHERE id = ?")
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  const config = JSON.parse(row.config_json) as RelayPairConfig;
  const secrets = await decryptRelaySecrets(opts.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  const entryConn = await profileConn(opts.db, opts.masterKey, row.entry_profile_id);
  const exitConn = await profileConn(opts.db, opts.masterKey, row.exit_profile_id);
  const desired = await buildRelayDesiredState({
    db: opts.db,
    relayPairId: opts.relayPairId,
    config,
    secrets,
    sshExec: opts.sshExec,
    entryConn,
    exitConn,
  });
  const entryChanged = filterChangedFiles(desired.entryDesired, desired.entryActual);
  const exitChanged = filterChangedFiles(desired.exitDesired, desired.exitActual);
  const entryDiff = diffFileMaps(desired.entryDesired, desired.entryActual).map((e) => ({
    ...e,
    path: redactRelayDiffPath(e.path),
  }));
  const exitDiff = diffFileMaps(desired.exitDesired, desired.exitActual).map((e) => ({
    ...e,
    path: redactRelayDiffPath(e.path),
  }));
  const exitActiveDrift = exitActiveStackDriftPaths(desired.exitDesired, desired.exitActual, desired.backboneActive);
  const wouldChange =
    Object.keys(entryChanged).length > 0 ||
    Object.keys(exitChanged).length > 0 ||
    exitActiveDrift.length > 0;
  return {
    entry: entryDiff,
    exit: exitDiff,
    wouldChange,
  };
}

export async function relayImportLive(opts: {
  db: Database;
  masterKey: Uint8Array;
  relayPairId: number;
  sshExec: SshExecFn;
  importSubscribers?: boolean;
}): Promise<{ imported: number; adoption: RelayAdoptionPublicSummary | undefined }> {
  const row = opts.db
    .query<{ entry_profile_id: number; exit_profile_id: number; config_json: string }, [number]>(
      "SELECT entry_profile_id, exit_profile_id, config_json FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  if (!row) throw new Error("not found");
  let config = JSON.parse(row.config_json) as RelayPairConfig;
  const entryConn = await profileConn(opts.db, opts.masterKey, row.entry_profile_id);
  const exitConn = await profileConn(opts.db, opts.masterKey, row.exit_profile_id);
  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const dockerImportRequirePaths = dockerE2e
    ? ([
        "/etc/vpn-relay/rathole-server.toml",
        "/etc/vpn-relay/fast.json",
        "/etc/vpn-relay/rathole-client.v4.toml",
        "/opt/vpn-manager/test-hy2/config.yaml",
      ] as const)
    : ([] as const);
  const entryFiles = await fetchRemoteFiles(opts.sshExec, entryConn, ENTRY_IMPORT_PATHS, 120_000, {
    requirePaths: dockerImportRequirePaths.filter((p) =>
      (ENTRY_IMPORT_PATHS as readonly string[]).includes(p),
    ),
  });
  const exitFiles = await fetchRemoteFiles(opts.sshExec, exitConn, EXIT_IMPORT_PATHS, 120_000, {
    requirePaths: dockerImportRequirePaths.filter((p) => (EXIT_IMPORT_PATHS as readonly string[]).includes(p)),
  });
  const dockerProbe: DockerProbeResult = await fetchDockerProbe(opts.sshExec, exitConn);
  exitFiles["__xui_panel_probe__"] = JSON.stringify(dockerProbe.panel);
  if (dockerProbe.panel.inbounds.length > 0) {
    exitFiles["__xui_inbounds_json__"] = JSON.stringify(dockerProbe.panel.inbounds);
  } else if (dockerProbe.panel.error && !dockerE2e) {
    throw new Error(`3x-ui panel: ${dockerProbe.panel.error}`);
  }

  const fileAdoption = buildAdoptionFromLiveFiles(entryFiles, exitFiles);
  const sidecarAdoptions =
    detectSidecarAdoptionsFromDockerProbe(dockerProbe) ?? detectSidecarAdoptionsFromImportFiles(exitFiles);
  let panelPatch: Partial<RelayAdoptionState> = {};
  if (dockerProbe.panel.inbounds.length > 0) {
    panelPatch = panelAdoptionFromDockerProbe(
      dockerProbe,
      exitFiles["/root/vpn-subs/subs-users.json"],
    );
  }

  config = mergeConfigAdoption(config, {
    ...fileAdoption,
    ...panelPatch,
    sidecarAdoptions,
  });
  const serverToml = entryFiles["/etc/vpn-relay/rathole-server.toml"] ?? "";
  config = applyRatholeServiceOrder(config, serverToml);
  const adoption = config.adoption;

  const prevSecretsRow = opts.db
    .query<{ secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(opts.relayPairId);
  let prevSecrets: Partial<RelayPairSecrets> = {};
  if (prevSecretsRow?.secrets_ciphertext?.length) {
    try {
      prevSecrets = await decryptRelaySecrets(
        opts.masterKey,
        prevSecretsRow.secrets_ciphertext,
        prevSecretsRow.secrets_nonce,
      );
    } catch {
      /* ignore corrupt ciphertext */
    }
  }

  const secrets = mergeImportedSecrets(
    prevSecrets,
    parseSecretsFromEntryFiles(entryFiles),
    parseSecretsFromExitFiles(exitFiles),
    secretsFromDockerProbe(dockerProbe),
    dockerProbe.panel.clients.length > 0
      ? {
          panelImportedClients: panelClientsFromDockerProbe(
            dockerProbe,
            exitFiles["/root/vpn-subs/subs-users.json"],
          ),
          subscriberPanelEmailsByToken: subscriberPanelEmailsByTokenFromSubsRaw(
            exitFiles["/root/vpn-subs/subs-users.json"],
          ),
        }
      : {
          subscriberPanelEmailsByToken: subscriberPanelEmailsByTokenFromSubsRaw(
            exitFiles["/root/vpn-subs/subs-users.json"],
          ),
        },
  );
  const enc = await encryptRelaySecrets(opts.masterKey, secrets);
  opts.db
    .query(
      `UPDATE relay_pairs SET config_json = ?, secrets_ciphertext = ?, secrets_nonce = ?, updated_at = datetime('now') WHERE id = ?`,
    )
    .run(JSON.stringify(config), enc.ciphertext, enc.nonce, opts.relayPairId);

  let imported = 0;
  if (opts.importSubscribers) {
    const subs = enrichSubsUserTrafficFromPanel(
      parseSubsUsersJson(exitFiles["/root/vpn-subs/subs-users.json"]),
      dockerProbe,
    );
    for (const s of subs) {
      opts.db
        .query(
          `INSERT INTO relay_subscribers (
             relay_pair_id, display_name, token, links_b64_lines, xray_json, singbox_json, clash_json,
             traffic_upload, traffic_download, traffic_total, traffic_expire
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(token) DO UPDATE SET
             traffic_upload = excluded.traffic_upload,
             traffic_download = excluded.traffic_download,
             traffic_total = excluded.traffic_total,
             traffic_expire = excluded.traffic_expire,
             updated_at = datetime('now')
           WHERE relay_pair_id = excluded.relay_pair_id`,
        )
        .run(
          opts.relayPairId,
          s.displayName,
          s.token,
          s.linksB64Lines,
          s.xrayJson,
          s.singboxJson,
          s.clashJson,
          s.trafficUpload,
          s.trafficDownload,
          s.trafficTotal,
          s.trafficExpire,
        );
      imported += 1;
    }
  }
  return { imported, adoption: adoption ? adoptionSummaryForApi(adoption) : undefined };
}