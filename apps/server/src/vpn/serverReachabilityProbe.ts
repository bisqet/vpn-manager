import type { Database } from "bun:sqlite";
// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { Client } from "ssh2";
import { decryptSshCredential, type DecodedSshCredential } from "./sshCredential";
import { getAppSettings } from "../db/appSettings";
import { getProfileMgmtTunnel } from "./mgmtTunnelDb";
import {
  isNetworkUnreachableSshError,
  resolveProfileSshEndpoint,
  type LocalPortProbeFn,
  type SshTransportKind,
} from "./mgmtTunnelTransport";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";
import { isTransientSshTransportError } from "./sshTransportErrors";
import { detectAndPersistProfileCountry } from "./profileNetworkEnvironment";

export type ServerReachabilityStatus = "unknown" | "checking" | "online" | "unreachable";

export type SshReachabilityCheckArgs = {
  host: string;
  port: number;
  user: string;
  credential: DecodedSshCredential;
  knownHostsFile?: string;
  timeoutMs: number;
};

export type SshReachabilityCheckOutcome = {
  reachable: boolean;
  latencyMs?: number;
  error?: string;
};

export type SshReachabilityCheckFn = (
  args: SshReachabilityCheckArgs,
) => Promise<SshReachabilityCheckOutcome>;

export type ServerReachabilityCheckResult = {
  reachable: boolean;
  latencyMs?: number;
  checkedAt: string;
  error?: string;
  transport?: SshTransportKind;
  suggestReverseTunnel?: boolean;
};

const DEFAULT_CHECK_TIMEOUT_MS = 9_000;
const DEFAULT_CHECK_MAX_ATTEMPTS = 3;
const DEFAULT_CHECK_RETRY_DELAY_MS = 450;

/** True for network/handshake hiccups worth retrying; never for auth or host-key failures. */
export function isTransientSshCheckError(error: string | undefined): boolean {
  return isTransientSshTransportError(error);
}
const MAX_ERROR_LENGTH = 240;

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Connection failed");
  const compact = raw.replace(/\s+/g, " ").trim();
  return compact.length > MAX_ERROR_LENGTH
    ? `${compact.slice(0, MAX_ERROR_LENGTH - 1)}…`
    : compact || "Connection failed";
}

export function defaultSshReachabilityCheck(
  args: SshReachabilityCheckArgs,
): Promise<SshReachabilityCheckOutcome> {
  return new Promise((resolve) => {
    const conn = new Client();
    const startedAt = performance.now();
    let settled = false;

    function finish(outcome: SshReachabilityCheckOutcome) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        /* ignore */
      }
      try {
        conn.destroy();
      } catch {
        /* ignore */
      }
      resolve(outcome);
    }

    const timer = setTimeout(() => {
      finish({
        reachable: false,
        error: `SSH connection timed out after ${args.timeoutMs}ms`,
      });
    }, args.timeoutMs);

    conn.on("ready", () => {
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      finish({ reachable: true, latencyMs });
    });

    conn.on("error", (err: Error) => {
      finish({ reachable: false, error: formatError(err) });
    });

    try {
      conn.connect(
        buildSsh2ConnectOptions({
          host: args.host,
          port: args.port,
          username: args.user,
          credential: args.credential,
          knownHostsFile: args.knownHostsFile,
          readyTimeoutMs: args.timeoutMs,
        }),
      );
    } catch (err) {
      finish({ reachable: false, error: formatError(err) });
    }
  });
}

type ProfileSshRow = {
  id: number;
  host: string;
  ssh_port: number;
  ssh_user: string;
  ssh_password_ciphertext: Uint8Array;
  ssh_password_nonce: Uint8Array;
};

export async function checkProfileServerStatus(opts: {
  db: Database;
  masterKey: Uint8Array;
  profileId: number;
  checker?: SshReachabilityCheckFn;
  timeoutMs?: number;
  /** Total attempts on transient network/handshake failures (default 3). */
  maxAttempts?: number;
  /** Backoff between attempts in ms (default 450). */
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  probeLocalPort?: LocalPortProbeFn;
}): Promise<ServerReachabilityCheckResult | null> {
  const row = opts.db
    .query<ProfileSshRow, [number]>(
      `SELECT id, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(opts.profileId);

  if (!row) {
    return null;
  }

  opts.db
    .query(
      `UPDATE vpn_profiles
       SET server_status = 'checking', server_status_error = NULL
       WHERE id = ?`,
    )
    .run(opts.profileId);

  let credential: DecodedSshCredential;
  try {
    credential = await decryptSshCredential(
      opts.masterKey,
      row.ssh_password_ciphertext,
      row.ssh_password_nonce,
    );
  } catch (err) {
    const checkedAt = new Date().toISOString();
    const error = `Failed to decrypt SSH credentials: ${formatError(err)}`;
    opts.db
      .query(
        `UPDATE vpn_profiles
         SET server_status = 'unreachable',
             server_latency_ms = NULL,
             server_status_error = ?,
             server_status_checked_at = ?
         WHERE id = ?`,
      )
      .run(error, checkedAt, opts.profileId);
    return { reachable: false, checkedAt, error, suggestReverseTunnel: false };
  }

  const checker = opts.checker ?? defaultSshReachabilityCheck;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const knownHostsFile = getAppSettings(opts.db).sshKnownHostsFile ?? undefined;

  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_CHECK_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULT_CHECK_RETRY_DELAY_MS);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const endpoint = await resolveProfileSshEndpoint(
    opts.db,
    opts.profileId,
    { host: row.host, port: row.ssh_port },
    { probeLocalPort: opts.probeLocalPort },
  );

  let usedTransport: SshTransportKind = endpoint.transport;
  let outcome: SshReachabilityCheckOutcome = { reachable: false, error: "SSH unreachable" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      outcome = await checker({
        host: endpoint.host,
        port: endpoint.port,
        user: row.ssh_user,
        credential,
        knownHostsFile,
        timeoutMs,
      });
    } catch (err) {
      outcome = { reachable: false, error: formatError(err) };
    }
    if (outcome.reachable || attempt === maxAttempts || !isTransientSshCheckError(outcome.error)) {
      break;
    }
    await sleep(retryDelayMs);
  }

  // If reverse tunnel attempt failed, fall back to direct SSH before marking unreachable
  if (!outcome.reachable && endpoint.viaTunnel) {
    try {
      const directOutcome = await checker({
        host: row.host,
        port: row.ssh_port,
        user: row.ssh_user,
        credential,
        knownHostsFile,
        timeoutMs,
      });
      if (directOutcome.reachable) {
        outcome = directOutcome;
        usedTransport = "direct";
      }
    } catch {
      // Keep the tunnel failure error
    }
  }

  const checkedAt = new Date().toISOString();
  const status: ServerReachabilityStatus = outcome.reachable ? "online" : "unreachable";
  const latencyMs =
    outcome.reachable && outcome.latencyMs != null
      ? Math.max(0, Math.round(outcome.latencyMs))
      : null;
  const error = outcome.reachable ? null : formatError(outcome.error ?? "SSH unreachable");

  opts.db
    .query(
      `UPDATE vpn_profiles
       SET server_status = ?,
           server_latency_ms = ?,
           server_status_error = ?,
           server_status_checked_at = ?
       WHERE id = ?`,
    )
    .run(status, latencyMs, error, checkedAt, opts.profileId);

  if (outcome.reachable) {
    const hostRow = opts.db
      .query<{ host: string }, [number]>(`SELECT host FROM vpn_profiles WHERE id = ?`)
      .get(opts.profileId);
    if (hostRow?.host) {
      await detectAndPersistProfileCountry(opts.db, opts.profileId, hostRow.host);
    }
  }

  const tunnelRow = getProfileMgmtTunnel(opts.db, opts.profileId);
  const hasActiveTunnel = Boolean(tunnelRow && tunnelRow.enabled === 1 && tunnelRow.mode !== "none");
  const suggestReverseTunnel =
    !outcome.reachable && !hasActiveTunnel && isNetworkUnreachableSshError(error);

  return {
    reachable: outcome.reachable,
    ...(latencyMs !== null ? { latencyMs } : {}),
    checkedAt,
    ...(error !== null ? { error } : {}),
    ...(outcome.reachable ? { transport: usedTransport } : {}),
    ...(suggestReverseTunnel ? { suggestReverseTunnel: true } : {}),
  };
}
