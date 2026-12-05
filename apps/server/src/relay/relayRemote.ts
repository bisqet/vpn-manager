import type { SshExecFn } from "../vpn/sshExec";

function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export async function fetchRemoteFiles(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; password: string },
  paths: readonly string[],
  timeoutMs = 120_000,
  opts?: { requirePaths?: readonly string[] },
): Promise<Record<string, string>> {
  const script = paths
    .map(
      (p) =>
        `if [ -f ${shellQuotePath(p)} ]; then echo "___FILE___${p}___"; bytes=$(wc -c < ${shellQuotePath(p)} | tr -d ' '); echo "___BYTES___$bytes___"; cat ${shellQuotePath(p)}; echo "___END___"; fi`,
    )
    .join("\n");
  const res = await sshExec({ ...conn, remoteScript: script, timeoutMs, stdoutLimit: 0 });
  const out: Record<string, string> = {};
  const require = new Set(opts?.requirePaths ?? []);
  let cursor = 0;

  for (const p of paths) {
    const start = `___FILE___${p}___`;
    const i = res.stdout.indexOf(start, cursor);
    if (i < 0) {
      if (require.has(p)) {
        throw new Error(`remote file missing on host: ${p}`);
      }
      continue;
    }
    const afterStart = res.stdout.slice(i + start.length);
    const bytesMark = afterStart.match(/^\n?___BYTES___(\d+)___\n?/);
    if (!bytesMark) {
      throw new Error(`remote file fetch incomplete for ${p}: missing byte count marker`);
    }
    const expectedBytes = Number(bytesMark[1]);
    if (!Number.isFinite(expectedBytes) || expectedBytes < 0) {
      throw new Error(`remote file fetch invalid byte count for ${p}`);
    }
    const bodyStart = i + start.length + bytesMark[0].length;
    const j = res.stdout.indexOf("___END___", bodyStart);
    if (j < 0) {
      throw new Error(`remote file fetch incomplete for ${p}: missing ___END___ marker (truncated SSH capture?)`);
    }
    let body = res.stdout.slice(bodyStart, j);
    if (body.startsWith("\n")) body = body.slice(1);
    const actualBytes = Buffer.byteLength(body, "utf8");
    if (actualBytes !== expectedBytes) {
      throw new Error(
        `remote file fetch size mismatch for ${p}: expected ${expectedBytes} bytes, got ${actualBytes}`,
      );
    }
    out[p] = body;
    cursor = j + "___END___".length;
  }
  return out;
}