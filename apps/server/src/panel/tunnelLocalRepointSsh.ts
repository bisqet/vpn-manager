import type { SshExecFn, SshExecResult } from "../vpn/sshExec";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import {
  decodeSshCredential,
  encodeSshKeyCredential,
  type DecodedSshCredential,
} from "../vpn/sshCredential";

export type TunnelNodeCredentials = {
  user: string;
  /** Decrypted DB plaintext (password or key envelope string). */
  password: string;
};

export function storedPlaintextFromCredential(credential: DecodedSshCredential): string {
  if (credential.kind === "password") {
    return credential.password;
  }
  return encodeSshKeyCredential({
    privateKey: credential.privateKey,
    passphrase: credential.passphrase,
  });
}

export const REPOINT_BANNER_WAIT_MS = 60_000;
export const REPOINT_ACK_POLL_MS = 130_000;

/** Installed panel path on transfer/switch targets (not the operator source tree). */
export const TUNNEL_LOCAL_SSH_SCRIPT_PATH =
  "/opt/vpn-manager/apps/server/scripts/tunnel-local-ssh-stdin.ts";

export async function execSshOnTunnelLocalPort(
  sshExec: SshExecFn,
  tunnelLocalPort: number,
  creds: TunnelNodeCredentials,
  remoteScript: string,
  timeoutMs = 60_000,
): Promise<SshExecResult> {
  return sshExec({
    host: "127.0.0.1",
    port: tunnelLocalPort,
    user: creds.user,
    credential: decodeSshCredential(creds.password),
    remoteScript,
    timeoutMs,
  });
}

export function buildTunnelLocalSshStdinPayload(
  tunnelLocalPort: number,
  creds: TunnelNodeCredentials,
  remoteScript: string,
  timeoutMs = 60_000,
): string {
  return JSON.stringify({
    host: "127.0.0.1",
    port: tunnelLocalPort,
    user: creds.user,
    password: creds.password,
    script: remoteScript,
    timeoutMs,
  });
}

export function renderExecTunnelLocalSshOnPrimaryHostScript(
  payloadJson: string,
  scriptPath = TUNNEL_LOCAL_SSH_SCRIPT_PATH,
  opts?: { prependBunPath?: boolean },
): string {
  const b64 = Buffer.from(payloadJson, "utf8").toString("base64");
  const safePath = scriptPath.replace(/'/g, `'\\''`);
  const pathLine =
    opts?.prependBunPath === false
      ? ""
      : `export PATH="/root/.bun/bin:/usr/local/bin:$PATH"`;
  return `set -euo pipefail
${pathLine}
BUN="$(command -v bun)"
printf '%s' '${b64}' | base64 -d | "$BUN" '${safePath}'`;
}

export function parseTunnelLocalSshRemoteStdout(stdout: string): SshExecResult | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as SshExecResult;
  } catch {
    return null;
  }
}

export async function execSshOnTunnelViaPrimaryHost(
  sshExec: SshExecFn,
  primarySsh: ProfileSshTarget,
  tunnelLocalPort: number,
  creds: TunnelNodeCredentials,
  remoteScript: string,
  timeoutMs = 60_000,
): Promise<SshExecResult> {
  const payload = buildTunnelLocalSshStdinPayload(tunnelLocalPort, creds, remoteScript, timeoutMs);
  const runScript = renderExecTunnelLocalSshOnPrimaryHostScript(payload);
  const res = await execSshWithMgmtTunnelFallback(sshExec, primarySsh, {
    remoteScript: runScript,
    timeoutMs: timeoutMs + 15_000,
  });
  if (res.code !== 0) {
    return {
      code: res.code,
      stdout: res.stdout,
      stderr: res.stderr || "tunnel local ssh wrapper failed",
    };
  }
  const parsed = parseTunnelLocalSshRemoteStdout(res.stdout);
  if (!parsed) {
    return {
      code: 1,
      stdout: res.stdout,
      stderr: res.stderr || "invalid tunnel ssh json",
    };
  }
  return parsed;
}

export type TunnelExecFn = (script: string, timeoutMs?: number) => Promise<SshExecResult>;

export function createTunnelExec(opts: {
  runPortalLocally: boolean;
  sshExec: SshExecFn;
  primarySsh?: ProfileSshTarget;
  tunnelLocalPort: number;
  creds: TunnelNodeCredentials;
}): TunnelExecFn {
  if (opts.runPortalLocally) {
    return (script, timeoutMs) =>
      execSshOnTunnelLocalPort(opts.sshExec, opts.tunnelLocalPort, opts.creds, script, timeoutMs);
  }
  const primarySsh = opts.primarySsh;
  if (!primarySsh) {
    throw new Error("primarySsh required when portal is not local");
  }
  return (script, timeoutMs) =>
    execSshOnTunnelViaPrimaryHost(
      opts.sshExec,
      primarySsh,
      opts.tunnelLocalPort,
      opts.creds,
      script,
      timeoutMs,
    );
}