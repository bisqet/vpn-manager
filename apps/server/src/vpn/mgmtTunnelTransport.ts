import type { Database } from "bun:sqlite";
import { createConnection } from "node:net";
import { getProfileMgmtTunnel } from "./mgmtTunnelDb";
import type { DecodedSshCredential } from "./sshCredential";
import type { SshExecArgs, SshExecFn, SshExecResult } from "./sshExec";
import {
  formatSshErrorMessage,
  isSshAuthError,
  isSshTransportError,
  isTransientSshTransportError,
} from "./sshTransportErrors";

export type SshTransportKind = "direct" | "vless-reality" | "cdn";

export type ResolvedSshEndpoint = {
  host: string;
  port: number;
  transport: SshTransportKind;
  viaTunnel: boolean;
};

export type LocalPortProbeFn = (port: number, timeoutMs?: number) => Promise<boolean>;

const SSH_BANNER_PREFIX = "SSH-";

/** True when local reverse-tunnel portal speaks SSH (not merely accepting TCP). */
export function defaultProbeLocalPort(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8", 0, Math.min(chunk.length, 8)).startsWith(SSH_BANNER_PREFIX)) {
        finish(true);
      }
    });
    socket.once("connect", () => {
      /* wait for SSH- banner or close/timeout — wedged portals accept then reset */
    });
  });
}

export async function resolveProfileSshEndpoint(
  db: Database,
  profileId: number,
  direct: { host: string; port: number },
  opts?: { probeLocalPort?: LocalPortProbeFn },
): Promise<ResolvedSshEndpoint> {
  const tunnel = getProfileMgmtTunnel(db, profileId);
  if (tunnel && tunnel.enabled === 1 && tunnel.mode !== "none") {
    const probe = opts?.probeLocalPort ?? defaultProbeLocalPort;
    const listening = await probe(tunnel.local_port);
    if (listening) {
      return {
        host: "127.0.0.1",
        port: tunnel.local_port,
        transport: tunnel.mode === "vless-reality" ? "vless-reality" : "cdn",
        viaTunnel: true,
      };
    }
  }
  return {
    host: direct.host,
    port: direct.port,
    transport: "direct",
    viaTunnel: false,
  };
}

/**
 * Returns true when an SSH failure looks like a network/DPI/firewall/timeout issue
 * (where a reverse SSH tunnel can help) rather than wrong credentials.
 */
export function isNetworkUnreachableSshError(error: string | null | undefined): boolean {
  if (!error) return true;
  return !isSshAuthError(error);
}

export type ProfileSshTarget = {
  host: string;
  port: number;
  user: string;
  credential: DecodedSshCredential;
  timeoutMs?: number;
  knownHostsFile?: string;
  viaTunnel: boolean;
  direct: { host: string; port: number };
};

export function buildProfileSshTarget(
  endpoint: ResolvedSshEndpoint,
  creds: { host: string; port: number; user: string; credential: DecodedSshCredential },
  extras?: { timeoutMs?: number; knownHostsFile?: string },
): ProfileSshTarget {
  return {
    host: endpoint.host,
    port: endpoint.port,
    user: creds.user,
    credential: creds.credential,
    timeoutMs: extras?.timeoutMs,
    knownHostsFile: extras?.knownHostsFile,
    viaTunnel: endpoint.viaTunnel,
    direct: { host: creds.host, port: creds.port },
  };
}

const DEFAULT_DIRECT_SSH_ATTEMPTS = 3;
const DEFAULT_DIRECT_RETRY_DELAY_MS = 450;

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}

export type MgmtTunnelSshPartial = Pick<
  SshExecArgs,
  "remoteScript" | "timeoutMs" | "stdoutLimit" | "readyTimeoutMs"
> & {
  /** Max SSH connection attempts (tunnel + direct fallback); default 1 + DEFAULT_DIRECT_SSH_ATTEMPTS. */
  maxAttempts?: number;
};

function connFromTarget(
  target: ProfileSshTarget,
  host: string,
  port: number,
  partial: MgmtTunnelSshPartial,
): SshExecArgs {
  return {
    host,
    port,
    user: target.user,
    credential: target.credential,
    knownHostsFile: target.knownHostsFile,
    timeoutMs: partial.timeoutMs ?? target.timeoutMs ?? 60_000,
    readyTimeoutMs: partial.readyTimeoutMs,
    remoteScript: partial.remoteScript,
    stdoutLimit: partial.stdoutLimit,
  };
}

async function execDirectWithRetries(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  partial: MgmtTunnelSshPartial,
  directAttempts: number,
): Promise<SshExecResult> {
  let lastErr: unknown;
  const attempts = Math.max(1, directAttempts);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await sshExec(
        connFromTarget(target, target.direct.host, target.direct.port, partial),
      );
    } catch (err) {
      lastErr = err;
      const msg = formatSshErrorMessage(err);
      if (isSshAuthError(msg)) throw err;
      const retry = attempt < attempts && isTransientSshTransportError(msg);
      if (!retry) throw err;
      await sleepMs(DEFAULT_DIRECT_RETRY_DELAY_MS);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(formatSshErrorMessage(lastErr));
}

/**
 * Run SSH on the resolved endpoint; on transport failure through the mgmt tunnel, fall back to direct SSH.
 */
export async function execSshWithMgmtTunnelFallback(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  partial: MgmtTunnelSshPartial,
): Promise<SshExecResult> {
  const maxAttempts = partial.maxAttempts ?? 1 + DEFAULT_DIRECT_SSH_ATTEMPTS;
  try {
    return await sshExec(connFromTarget(target, target.host, target.port, partial));
  } catch (firstErr) {
    const msg = formatSshErrorMessage(firstErr);
    if (!isSshTransportError(msg)) throw firstErr;
    const remaining = Math.max(0, maxAttempts - 1);
    if (remaining === 0) throw firstErr;
    return execDirectWithRetries(sshExec, target, partial, remaining);
  }
}
