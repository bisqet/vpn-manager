import { readFile, stat } from "node:fs/promises";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { buildSftpUploadFn } from "../vpn/sshSftp";
import type { CopyFileToRemoteFn } from "./panelTransfer";

/** Above this size, use SFTP. Multi‑MB base64-in-bash uploads are flaky over ssh exec. */
const SFTP_THRESHOLD_BYTES = 512 * 1024;

function remoteDirMode(remotePath: string): string {
  if (
    remotePath.startsWith("/tmp/") ||
    remotePath.startsWith("/var/lib/") ||
    remotePath.startsWith("/opt/")
  ) {
    return "755";
  }
  return "755";
}

export function buildCopyFileToRemoteViaSsh(sshExec: SshExecFn): CopyFileToRemoteFn {
  const sftpUpload = buildSftpUploadFn();
  return async ({ ssh, localPath, remotePath, mode = 0o600 }) => {
    const st = await stat(localPath);
    if (st.size >= SFTP_THRESHOLD_BYTES) {
      const body = await readFile(localPath);
      await sftpUpload(
        {
          host: ssh.host,
          port: ssh.port,
          user: ssh.user,
          password: ssh.password,
          timeoutMs: 600_000,
        },
        [{ remotePath, content: body, mode }],
        (args) =>
          execSshWithMgmtTunnelFallback(sshExec, ssh, {
            remoteScript: args.remoteScript,
            timeoutMs: args.timeoutMs,
          }).then((r) => ({ code: r.exitCode, stdout: r.stdout, stderr: r.stderr })),
      );
      return;
    }
    const body = await readFile(localPath);
    const digest = body.length;
    const b64 = Buffer.from(body).toString("base64");
    const remoteQ = remotePath.replace(/'/g, "'\\''");
    const dir = remotePath.replace(/\/[^/]+$/, "") || "/";
    const dirMode = remoteDirMode(remotePath);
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
    if (res.exitCode !== 0) {
      const hint = (res.stderr || res.stdout).trim().slice(0, 500);
      throw new Error(hint || "remote upload failed");
    }
    const written = Number(res.stdout.trim().split("\n").pop());
    if (written !== digest) {
      throw new Error(`remote size mismatch (expected ${digest}, got ${written})`);
    }
  };
}