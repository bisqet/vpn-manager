import { existsSync } from "node:fs";
import type { SshExecFn, SshExecResult } from "../vpn/sshExec";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";

export type TunnelNodeCredentials = {
  user: string;
  password: string;
};

export const REPOINT_BANNER_WAIT_MS = 60_000;
export const REPOINT_ACK_POLL_MS = 130_000;

function tunnelLocalSshScriptPath(repoRoot: string): string {
  if (existsSync("/opt/vpn-manager/apps/server/scripts/tunnel-local-ssh-stdin.ts")) {
    return "/opt/vpn-manager/apps/server/scripts/tunnel-local-ssh-stdin.ts";
  }
  return `${repoRoot}/apps/server/scripts/tunnel-local-ssh-stdin.ts`;
}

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
    password: creds.password,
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

export async function execSshOnTunnelViaPrimaryHost(
  sshExec: SshExecFn,
  primarySsh: ProfileSshTarget,
  repoRoot: string,
  tunnelLocalPort: number,
  creds: TunnelNodeCredentials,
  remoteScript: string,
  timeoutMs = 60_000,
): Promise<SshExecResult> {
  const payload = buildTunnelLocalSshStdinPayload(tunnelLocalPort, creds, remoteScript, timeoutMs);
  const scriptPath = tunnelLocalSshScriptPath(repoRoot).replace(/'/g, `'\\''"'"'\\''`);
  const escapedPayload = payload.replace(/'/g, `'\\''"'"'\\''`);
  const runScript = `set -euo pipefail
printf '%s' '${escapedPayload}' | bun '${scriptPath}'`;
  const res = await execSshWithMgmtTunnelFallback(sshExec, primarySsh, {
    remoteScript: runScript,
    timeoutMs: timeoutMs + 15_000,
  });
  if (res.code !== 0) return res;
  try {
    const parsed = JSON.parse(res.stdout.trim()) as SshExecResult;
    return parsed;
  } catch {
    return { code: res.code, stdout: res.stdout, stderr: res.stderr || "invalid tunnel ssh json" };
  }
}

export type TunnelExecFn = (script: string, timeoutMs?: number) => Promise<SshExecResult>;

export function createTunnelExec(opts: {
  runPortalLocally: boolean;
  sshExec: SshExecFn;
  primarySsh?: ProfileSshTarget;
  repoRoot: string;
  tunnelLocalPort: number;
  creds: TunnelNodeCredentials;
}): TunnelExecFn {
  if (opts.runPortalLocally) {
    return (script, timeoutMs) =>
      execSshOnTunnelLocalPort(opts.sshExec, opts.tunnelLocalPort, opts.creds, script, timeoutMs);
  }
  if (!opts.primarySsh) {
    throw new Error("primarySsh required when portal is not local");
  }
  return (script, timeoutMs) =>
    execSshOnTunnelViaPrimaryHost(
      opts.sshExec,
      opts.primarySsh,
      opts.repoRoot,
      opts.tunnelLocalPort,
      opts.creds,
      script,
      timeoutMs,
    );
}