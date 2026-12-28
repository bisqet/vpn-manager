import { readFile, stat } from "node:fs/promises";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn, type SshConnArgs } from "../vpn/sshSftp";
import { isTransientSshTransportError } from "../vpn/sshTransportErrors";
import type { CopyFileToRemoteFn } from "./panelTransfer";

/** Above this size, use SFTP. Multi‑MB base64-in-bash uploads are flaky over ssh exec. */
const SFTP_THRESHOLD_BYTES = 512 * 1024;

export function buildCopyFileToRemoteViaSsh(sshExec: SshExecFn): CopyFileToRemoteFn {
  const sftpUpload = buildSftpUploadFn();
  return async ({ ssh, localPath, remotePath, mode = 0o600 }) => {
    const st = await stat(localPath);
    if (st.size >= SFTP_THRESHOLD_BYTES) {
      const body = await readFile(localPath);
      const files = [{ remotePath, content: body, mode }];
      const sshExecAdapter = (args: { remoteScript: string; timeoutMs: number }) =>
        execSshWithMgmtTunnelFallback(sshExec, ssh, {
          remoteScript: args.remoteScript,
          timeoutMs: args.timeoutMs,
        }).then((r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr }));

      const sftpConn = (target: ProfileSshTarget, host: string, port: number): SshConnArgs => ({
        host,
        port,
        user: target.user,
        credential: target.credential,
        timeoutMs: 600_000,
        knownHostsFile: target.knownHostsFile,
      });

      try {
        await sftpUpload(sftpConn(ssh, ssh.host, ssh.port), files, sshExecAdapter);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ssh.viaTunnel && isTransientSshTransportError(msg)) {
          await sftpUpload(
            sftpConn(ssh, ssh.direct.host, ssh.direct.port),
            files,
            (args) =>
              sshExec({
                host: ssh.direct.host,
                port: ssh.direct.port,
                user: ssh.user,
                credential: ssh.credential,
                knownHostsFile: ssh.knownHostsFile,
                remoteScript: args.remoteScript,
                timeoutMs: args.timeoutMs,
              }).then((r) => ({ code: r.code, stdout: r.stdout, stderr: r.stderr })),
          );
        } else {
          throw err;
        }
      }
      return;
    }
    const body = await readFile(localPath);
    const digest = body.length;
    const b64 = Buffer.from(body).toString("base64");
    const remoteQ = remotePath.replace(/'/g, "'\\''");
    const dir = remotePath.replace(/\/[^/]+$/, "") || "/";
    const script = `set -euo pipefail
mkdir -p '${dir.replace(/'/g, "'\\''")}'
tmp=$(mktemp '${dir.replace(/'/g, "'\\''")}/.vpnmgr-upload.XXXXXX')
echo '${b64}' | base64 -d > "$tmp"
chmod ${mode.toString(8)} "$tmp"
mv -f "$tmp" '${remoteQ}'
wc -c < '${remoteQ}'
`;
    const res = await execSshWithMgmtTunnelFallback(sshExec, ssh, {
      remoteScript: script,
      timeoutMs: 300_000,
    });
    if (res.code !== 0) {
      const hint = (res.stderr || res.stdout).trim().slice(0, 500);
      throw new Error(hint || "remote upload failed");
    }
    const written = Number(res.stdout.trim().split("\n").pop());
    if (written !== digest) {
      throw new Error(`remote size mismatch (expected ${digest}, got ${written})`);
    }
  };
}