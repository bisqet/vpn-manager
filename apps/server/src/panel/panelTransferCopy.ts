import { readFile } from "node:fs/promises";
import { execSshWithMgmtTunnelFallback } from "../vpn/mgmtTunnelTransport";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import type { CopyFileToRemoteFn } from "./panelTransfer";

export function buildCopyFileToRemoteViaSsh(sshExec: SshExecFn): CopyFileToRemoteFn {
  return async ({ ssh, localPath, remotePath, mode = 0o600 }) => {
    const body = await readFile(localPath);
    const digest = body.length;
    const b64 = Buffer.from(body).toString("base64");
    const remoteQ = remotePath.replace(/'/g, "'\\''");
    const dir = remotePath.replace(/\/[^/]+$/, "") || "/";
    const script = `set -euo pipefail
install -d -m 700 '${dir.replace(/'/g, "'\\''")}'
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
      throw new Error(res.stderr || "remote upload failed");
    }
    const written = Number(res.stdout.trim().split("\n").pop());
    if (written !== digest) {
      throw new Error(`remote size mismatch (expected ${digest}, got ${written})`);
    }
  };
}