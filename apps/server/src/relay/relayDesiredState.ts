import type { Database } from "bun:sqlite";
import { patchEntryFastJsonForSubscribers } from "./entryFastJsonPatch";
import { buildExitDeploySftpFiles } from "./relayExitSubsDeploy";
import { listRelaySubscribers } from "./relaySubscriberDb";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { fetchRemoteFiles } from "./relayRemote";
import type { SshExecFn } from "../vpn/sshExec";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { renderedRelayRemotePaths } from "./relayApplyPaths";

const e2eXrayPath = "/usr/local/etc/xray/e2e-config.json";

export type RelayDesiredState = {
  entryDesired: Record<string, string>;
  exitDesired: Record<string, string>;
  entryActual: Record<string, string>;
  exitActual: Record<string, string>;
  secrets: RelayPairSecrets;
  pathLists: { entry: string[]; exit: string[] };
  backboneActive: "v4" | "v6";
};

function readBackboneActive(exitActual: Record<string, string>): "v4" | "v6" {
  const raw = exitActual["/etc/vpn-relay/backbone.active"]?.trim();
  return raw === "v4" ? "v4" : "v6";
}

export async function buildRelayDesiredState(opts: {
  db: Database;
  relayPairId: number;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  sshExec: SshExecFn;
  entryConn: { host: string; port: number; user: string; password: string; timeoutMs?: number };
  exitConn: { host: string; port: number; user: string; password: string; timeoutMs?: number };
}): Promise<RelayDesiredState> {
  const dockerE2e = process.env.RELAY_E2E_LOCAL_XRAY === "1";
  const skipExitSubsPipeline = opts.config.adoption?.skipExitSubsPipeline === true;
  let secrets = opts.secrets;
  const pathLists = renderedRelayRemotePaths(opts.config, secrets);

  const subsRows = listRelaySubscribers(opts.db, opts.relayPairId);
  const subsUserPaths = subsRows.flatMap((r) =>
    r.disabled === 1
      ? []
      : [`/root/vpn-subs/users/${r.token}/amneziawg.conf`, `/root/vpn-subs/users/${r.token}/xray.json`],
  );
  const exitPrefetchPaths = [...new Set([...pathLists.exit, e2eXrayPath, ...subsUserPaths])];

  const entryActual = await fetchRemoteFiles(opts.sshExec, opts.entryConn, pathLists.entry);
  const exitActual = await fetchRemoteFiles(opts.sshExec, opts.exitConn, exitPrefetchPaths);
  const backboneActive = readBackboneActive(exitActual);

  let e2eXrayJson: string | undefined;
  if (dockerE2e) {
    const onHost = exitActual[e2eXrayPath];
    if (onHost !== undefined && onHost.length > 0) {
      e2eXrayJson = onHost;
    } else if (!skipExitSubsPipeline || subsRows.length > 0) {
      const subs = subsRows.map((s) => ({
        token: s.token,
        displayName: s.display_name,
        disabled: s.disabled === 1,
      }));
      const local = await provisionRelayExitLocalPanel({
        config: opts.config,
        secrets,
        subscribers: subs,
      });
      secrets = local.secrets;
      e2eXrayJson = local.xrayJson;
    }
  }

  let entryDesired = { ...renderEntryRelayFiles(opts.config, secrets).files };
  if (secrets.entryFastJsonSnapshot && subsRows.length > 0) {
    const patched = patchEntryFastJsonForSubscribers(
      secrets.entryFastJsonSnapshot,
      subsRows.map((s) => ({ token: s.token, disabled: s.disabled === 1 })),
      secrets,
    );
    secrets = patched.secrets;
    entryDesired["/etc/vpn-relay/fast.json"] = patched.text;
  }

  let exitDesired = { ...renderExitRelayFiles(opts.config, secrets).files };
  if (e2eXrayJson) exitDesired[e2eXrayPath] = e2eXrayJson;

  const manageExitSubs = !skipExitSubsPipeline || subsRows.length > 0;
  if (!manageExitSubs) {
    for (const p of Object.keys(exitDesired)) {
      if (p.startsWith("/root/vpn-subs/")) delete exitDesired[p];
    }
  } else {
    const exitDeploy = await buildExitDeploySftpFiles({
      db: opts.db,
      relayPairId: opts.relayPairId,
      config: opts.config,
      secrets,
      onHostFiles: exitActual,
    });
    secrets = exitDeploy.secrets;
    exitDesired = { ...exitDesired, ...exitDeploy.files };
    const missingOnHost = Object.keys(exitDeploy.files).filter((p) => exitActual[p] === undefined);
    if (missingOnHost.length > 0) {
      Object.assign(exitActual, await fetchRemoteFiles(opts.sshExec, opts.exitConn, missingOnHost));
    }
  }

  return {
    entryDesired,
    exitDesired,
    entryActual,
    exitActual,
    secrets,
    pathLists,
    backboneActive,
  };
}