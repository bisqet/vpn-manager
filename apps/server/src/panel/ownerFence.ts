import type { Database } from "bun:sqlite";
import { getPanelControlPlane, setPanelRole } from "./controlPlaneDb";
import { resolveProfileSshConnection } from "./profileSshConn";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { getAppSettings } from "../db/appSettings";
import { formatSshErrorMessage, isSshTransportError } from "../vpn/sshTransportErrors";
import type { TransferStepNodeRef } from "./panelTransfer";

export const OWNER_JSON_PATH = "/etc/vpn-manager/owner.json";

export type OwnerStamp = {
  instanceId: string;
  epoch: number;
  updatedAt: string;
};

export class PanelFencedError extends Error {
  readonly code = "PANEL_FENCED";
  readonly localEpoch: number;
  readonly remoteEpoch: number;
  readonly remoteInstanceId: string;

  constructor(opts: { localEpoch: number; remoteEpoch: number; remoteInstanceId: string; message: string }) {
    super(opts.message);
    this.name = "PanelFencedError";
    this.localEpoch = opts.localEpoch;
    this.remoteEpoch = opts.remoteEpoch;
    this.remoteInstanceId = opts.remoteInstanceId;
  }
}

const READ_OWNER_SCRIPT = `set -e
if [ -f ${OWNER_JSON_PATH} ]; then
  cat ${OWNER_JSON_PATH}
else
  echo '{}'
fi
`;

const WRITE_OWNER_SCRIPT = (payloadB64: string) => `set -e
install -d -m 700 /etc/vpn-manager
tmp=$(mktemp /etc/vpn-manager/owner.json.XXXXXX)
echo '${payloadB64}' | base64 -d > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" ${OWNER_JSON_PATH}
cat ${OWNER_JSON_PATH}
`;

export function parseOwnerJson(stdout: string): OwnerStamp | null {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "{}") {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<OwnerStamp>;
    if (typeof parsed.instanceId !== "string" || typeof parsed.epoch !== "number") {
      return null;
    }
    return {
      instanceId: parsed.instanceId,
      epoch: parsed.epoch,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

function remoteEpoch(remote: OwnerStamp | null): number {
  return remote?.epoch ?? 0;
}

function shouldFenceLocal(
  local: { instanceId: string; epoch: number },
  remote: OwnerStamp | null,
): boolean {
  const re = remoteEpoch(remote);
  if (re > local.epoch) return true;
  if (re === local.epoch && remote && remote.instanceId !== local.instanceId) return true;
  return false;
}

export async function checkAndStampNodeOwner(opts: {
  db: Database;
  sshExec: SshExecFn;
  sshConfig: ProfileSshTarget;
  allowStamp: boolean;
}): Promise<OwnerStamp | null> {
  const local = getPanelControlPlane(opts.db);
  const readRes = await execSshWithMgmtTunnelFallback(opts.sshExec, opts.sshConfig, {
    remoteScript: READ_OWNER_SCRIPT,
    timeoutMs: 30_000,
  });
  const readCode = readRes.code;
  if (readCode !== 0) {
    throw new Error(readRes.stderr || "Failed to read owner stamp on remote node");
  }
  const remote = parseOwnerJson(readRes.stdout);
  const trimmed = readRes.stdout.trim();
  if (trimmed && trimmed !== "{}" && remote == null) {
    setPanelRole(opts.db, {
      role: "standby",
      lastFencedReason: "Remote owner.json is malformed; failing closed",
    });
    throw new PanelFencedError({
      localEpoch: local.epoch,
      remoteEpoch: 0,
      remoteInstanceId: "malformed",
      message: "Remote owner.json is malformed",
    });
  }

  if (shouldFenceLocal({ instanceId: local.instance_id, epoch: local.epoch }, remote)) {
    setPanelRole(opts.db, {
      role: "standby",
      lastFencedReason: `Remote owner epoch ${remoteEpoch(remote)} (${remote?.instanceId ?? "unknown"}) exceeds local epoch ${local.epoch}`,
    });
    throw new PanelFencedError({
      localEpoch: local.epoch,
      remoteEpoch: remoteEpoch(remote),
      remoteInstanceId: remote?.instanceId ?? "unknown",
      message: "Local panel was fenced due to remote ownership conflict",
    });
  }

  if (!opts.allowStamp) {
    return remote;
  }

  const stamp: OwnerStamp = {
    instanceId: local.instance_id,
    epoch: local.epoch,
    updatedAt: new Date().toISOString(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(stamp), "utf8").toString("base64");
  const writeRes = await execSshWithMgmtTunnelFallback(opts.sshExec, opts.sshConfig, {
    remoteScript: WRITE_OWNER_SCRIPT(payloadB64),
    timeoutMs: 30_000,
  });
  if (writeRes.code !== 0) {
    throw new Error(writeRes.stderr || "Failed to write owner stamp");
  }
  return parseOwnerJson(writeRes.stdout) ?? stamp;
}

export type StampProfileResult = {
  profileId: number;
  name: string;
  ok: boolean;
  detail: string;
};

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function stampOwnerOnReachableProfiles(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  instanceId: string;
  epoch: number;
  onNodeStamped?: (node: TransferStepNodeRef, result: StampProfileResult) => void;
}): Promise<StampProfileResult[]> {
  const settings = getAppSettings(opts.db);
  if (!settings.vpnSshEnabled) {
    return [];
  }

  const rows = opts.db
    .query<{ id: number; label: string }, []>(
      `SELECT id, label FROM vpn_profiles ORDER BY id`,
    )
    .all();

  return mapWithConcurrency(rows, 4, async (row) => {
    const name = row.label;
    const node: TransferStepNodeRef = { profileId: row.id, label: name };
    try {
      const conn = await resolveProfileSshConnection(opts.db, opts.masterKey, row.id);
      let readRes: { code: number; stdout: string; stderr: string };
      try {
        readRes = await execSshWithMgmtTunnelFallback(opts.sshExec, conn, {
          remoteScript: READ_OWNER_SCRIPT,
          timeoutMs: 15_000,
          readyTimeoutMs: 8_000,
          maxAttempts: 2,
        });
      } catch (readErr) {
        const msg = formatSshErrorMessage(readErr);
        if (isSshTransportError(msg)) {
          const result: StampProfileResult = {
            profileId: row.id,
            name,
            ok: false,
            detail: `read transport error: ${msg}`,
          };
          opts.onNodeStamped?.(node, result);
          return result;
        }
        throw readErr;
      }
      const readCode = readRes.code;
      if (readCode === 0) {
        const remote = parseOwnerJson(readRes.stdout);
        if (remote && remote.epoch > opts.epoch) {
          const result: StampProfileResult = {
            profileId: row.id,
            name,
            ok: false,
            detail: `skip: remote epoch ${remote.epoch} > ${opts.epoch}`,
          };
          opts.onNodeStamped?.(node, result);
          return result;
        }
      }
      const stamp: OwnerStamp = {
        instanceId: opts.instanceId,
        epoch: opts.epoch,
        updatedAt: new Date().toISOString(),
      };
      const payloadB64 = Buffer.from(JSON.stringify(stamp), "utf8").toString("base64");
      const writeRes = await execSshWithMgmtTunnelFallback(opts.sshExec, conn, {
        remoteScript: WRITE_OWNER_SCRIPT(payloadB64),
        timeoutMs: 15_000,
        readyTimeoutMs: 8_000,
        maxAttempts: 2,
      });
      if (writeRes.code !== 0) {
        const result: StampProfileResult = {
          profileId: row.id,
          name,
          ok: false,
          detail: writeRes.stderr?.slice(0, 200) || "ssh write failed",
        };
        opts.onNodeStamped?.(node, result);
        return result;
      }
      const result = { profileId: row.id, name, ok: true, detail: "stamped" };
      opts.onNodeStamped?.(node, result);
      return result;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      const result = { profileId: row.id, name, ok: false, detail };
      opts.onNodeStamped?.(node, result);
      return result;
    }
  });
}