import { sha256Hex } from "../vpn/sshSftp";
import { execSshWithMgmtTunnelFallback, type ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Per-path SHA-256 of remote regular files (null when missing). */
export async function fetchRemoteSha256Digests(
  sshExec: SshExecFn,
  target: ProfileSshTarget,
  paths: readonly string[],
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  if (paths.length === 0) return result;
  const script = paths
    .map((p, i) => {
      const q = shellQuote(p);
      return `if [ -f ${q} ]; then echo "DIGEST_BEGIN_${i}"; sha256sum ${q} | awk '{print $1}'; else echo "DIGEST_BEGIN_${i}"; echo "__MISSING__"; fi`;
    })
    .join("\n");
  const res = await execSshWithMgmtTunnelFallback(sshExec, target, {
    remoteScript: script,
    timeoutMs: 120_000,
    stdoutLimit: 0,
  });
  if (res.code !== 0) {
    throw new Error(`remote sha256 probe failed (exit ${res.code}): ${res.stderr || res.stdout}`.trim());
  }
  const stdout = res.stdout ?? "";
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    const begin = `DIGEST_BEGIN_${i}`;
    const start = stdout.indexOf(begin);
    if (start < 0) {
      result[path] = null;
      continue;
    }
    const after = stdout.slice(start + begin.length).trimStart();
    const digestLine = after.split(/\r?\n/)[0]?.trim() ?? "";
    result[path] = digestLine === "__MISSING__" || !digestLine ? null : digestLine;
  }
  return result;
}

/** SHA-256 of the bytes SFTP writes. Do not add a trailing newline the upload does not contain. */
export function desiredFileSha256(content: string): string {
  return sha256Hex(content);
}

export function remoteArtifactDigestsMatch(
  desiredFiles: Record<string, string>,
  remoteDigests: Record<string, string | null>,
  opts?: { skipPaths?: ReadonlySet<string> },
): boolean {
  for (const [path, content] of Object.entries(desiredFiles)) {
    if (opts?.skipPaths?.has(path)) continue;
    const want = desiredFileSha256(content);
    const got = remoteDigests[path];
    if (got == null || got !== want) return false;
  }
  return true;
}