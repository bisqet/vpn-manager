import type { Database } from "bun:sqlite";
import { assertCanMutateProfile } from "../panel/panelRemoteFence";
import { resolveProfileSshConnection } from "../panel/profileSshConn";
import { execSshWithMgmtTunnelFallback } from "./mgmtTunnelTransport";
import type { SshExecFn } from "./sshExec";
import {
  parseHostNethealInstallOutput,
  renderHostNethealInstallerScript,
  type ParsedHostNethealInstallResult,
} from "./hostNetheal";

export type HostNethealApplyResult = {
  ok: boolean;
  changedInterfacesFile: boolean;
  interfaces: string[];
  timerActive: boolean;
  log: string;
  skipped?: boolean;
};

const STATUS_REMOTE_SCRIPT = `set -euo pipefail
TIMER_ACTIVE=0
if systemctl is-active vpn-manager-netheal.timer >/dev/null 2>&1; then
  TIMER_ACTIVE=1
fi
echo "___NETHEAL_STATUS___"
echo "timerActive=$TIMER_ACTIVE"
echo "___NETHEAL_STATUS_END___"
journalctl -t vpn-manager-netheal -n 20 --no-pager 2>/dev/null || true
`;

export type HostNethealStatusResult = {
  timerActive: boolean;
  journalLines: string[];
};

export function parseHostNethealStatusOutput(stdout: string): HostNethealStatusResult {
  const start = stdout.indexOf("___NETHEAL_STATUS___");
  const end = stdout.indexOf("___NETHEAL_STATUS_END___");
  let timerActive = false;
  let journalPart = stdout;
  if (start >= 0 && end > start) {
    const block = stdout.slice(start, end);
    for (const line of block.split("\n")) {
      if (line.startsWith("timerActive=")) {
        timerActive = line.slice("timerActive=".length).trim() === "1";
      }
    }
    journalPart = stdout.slice(end + "___NETHEAL_STATUS_END___".length);
  }
  const journalLines = journalPart
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return { timerActive, journalLines: journalLines.slice(-20) };
}

function mergeInstallLog(stdout: string, stderr: string): string {
  const parts = [stdout.trim(), stderr.trim()].filter(Boolean);
  return parts.join("\n");
}

export async function applyHostNethealOnServer(opts: {
  db: Database;
  masterKey: Uint8Array;
  profileId: number;
  sshExec: SshExecFn;
}): Promise<HostNethealApplyResult> {
  await assertCanMutateProfile(opts.db, opts.masterKey, opts.sshExec, opts.profileId);
  const sshTarget = await resolveProfileSshConnection(opts.db, opts.masterKey, opts.profileId);
  const remoteScript = renderHostNethealInstallerScript();
  const res = await execSshWithMgmtTunnelFallback(opts.sshExec, sshTarget, {
    remoteScript,
    timeoutMs: 180_000,
  });
  const log = mergeInstallLog(res.stdout, res.stderr);
  if (res.code !== 0) {
    return {
      ok: false,
      changedInterfacesFile: false,
      interfaces: [],
      timerActive: false,
      log,
    };
  }
  const parsed: ParsedHostNethealInstallResult | null = parseHostNethealInstallOutput(res.stdout);
  if (!parsed) {
    return {
      ok: false,
      changedInterfacesFile: false,
      interfaces: [],
      timerActive: false,
      log: `${log}\n(missing install result markers)`,
    };
  }
  return {
    ok: true,
    changedInterfacesFile: parsed.changedInterfacesFile,
    interfaces: parsed.interfaces,
    timerActive: parsed.timerActive,
    log,
    ...(parsed.skipped ? { skipped: true } : {}),
  };
}

export async function fetchHostNethealStatus(opts: {
  db: Database;
  masterKey: Uint8Array;
  profileId: number;
  sshExec: SshExecFn;
}): Promise<HostNethealStatusResult> {
  const sshTarget = await resolveProfileSshConnection(opts.db, opts.masterKey, opts.profileId);
  const res = await execSshWithMgmtTunnelFallback(opts.sshExec, sshTarget, {
    remoteScript: STATUS_REMOTE_SCRIPT,
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    return { timerActive: false, journalLines: [] };
  }
  return parseHostNethealStatusOutput(res.stdout);
}

/** Best-effort install after a profile is created; never throws. */
export function scheduleHostNethealInstallForNewProfile(opts: {
  db: Database;
  masterKey: Uint8Array;
  profileId: number;
  sshExec: SshExecFn;
}): void {
  void applyHostNethealOnServer(opts).then((result) => {
    if (!result.ok) {
      console.warn(
        `host-netheal: auto-install failed for profile ${opts.profileId}: ${result.log.slice(0, 400)}`,
      );
    }
  });
}