import type { Database } from "bun:sqlite";
import { createConnection } from "node:net";
import { getProfileMgmtTunnel } from "./mgmtTunnelDb";

export type SshTransportKind = "direct" | "vless-reality" | "cdn";

export type ResolvedSshEndpoint = {
  host: string;
  port: number;
  transport: SshTransportKind;
  viaTunnel: boolean;
};

export type LocalPortProbeFn = (port: number, timeoutMs?: number) => Promise<boolean>;

export function defaultProbeLocalPort(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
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

const AUTH_ERROR_PATTERNS = [
  /all configured authentication methods failed/i,
  /authentication failed/i,
  /permission denied/i,
  /failed to decrypt ssh credentials/i,
  /host key verification failed/i,
];

/**
 * Returns true when an SSH failure looks like a network/DPI/firewall/timeout issue
 * (where a reverse SSH tunnel can help) rather than wrong credentials.
 */
export function isNetworkUnreachableSshError(error: string | null | undefined): boolean {
  if (!error) return true;
  for (const pat of AUTH_ERROR_PATTERNS) {
    if (pat.test(error)) {
      return false;
    }
  }
  return true;
}
