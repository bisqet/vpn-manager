import type { SshExecFn } from "../vpn/sshExec";
import { execSshWithMgmtTunnelFallback, type ProfileSshTarget } from "../vpn/mgmtTunnelTransport";

function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export type RemoteFileFetchPathResult = {
  path: string;
  ok: boolean;
  bytes?: number;
  code: number;
  stderrSnippet: string;
  stdoutLen: number;
  stdoutHead: string;
  error?: string;
};

function parseFetchedFileMap(
  stdoutRaw: string,
  paths: readonly string[],
  opts?: { requirePaths?: readonly string[] },
): Record<string, string> {
  const stdout = stdoutRaw;
  const out: Record<string, string> = {};
  const require = new Set(opts?.requirePaths ?? []);
  let cursor = 0;

  for (const p of paths) {
    const start = `___FILE___${p}___`;
    let i = stdout.indexOf(start, cursor);
    let bytesMark: RegExpMatchArray | null = null;
    while (i >= 0) {
      const afterStart = stdout.slice(i + start.length);
      bytesMark = afterStart.match(/^\r?\n?___BYTES___(\d+)___\r?\n?/);
      if (bytesMark) break;
      i = stdout.indexOf(start, i + start.length);
    }
    if (i < 0) {
      if (require.has(p)) {
        throw new Error(`remote file missing on host: ${p}`);
      }
      continue;
    }
    if (!bytesMark) {
      throw new Error(`remote file fetch incomplete for ${p}: missing byte count marker`);
    }
    const expectedBytes = Number(bytesMark[1]);
    if (!Number.isFinite(expectedBytes) || expectedBytes < 0) {
      throw new Error(`remote file fetch invalid byte count for ${p}`);
    }
    const bodyStart = i + start.length + bytesMark[0].length;
    const j = stdout.indexOf("___END___", bodyStart);
    if (j < 0) {
      throw new Error(`remote file fetch incomplete for ${p}: missing ___END___ marker (truncated SSH capture?)`);
    }
    let body = stdout.slice(bodyStart, j);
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

export async function fetchRemoteFiles(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential },
  paths: readonly string[],
  timeoutMs = 120_000,
  opts?: { requirePaths?: readonly string[]; sshTarget?: ProfileSshTarget },
): Promise<Record<string, string>> {
  const script = `${paths
    .map(
      (p) =>
        `if [ -f ${shellQuotePath(p)} ]; then echo "___FILE___${p}___"; bytes=$(wc -c < ${shellQuotePath(p)} | tr -d ' \\n'); echo "___BYTES___\${bytes}___"; cat ${shellQuotePath(p)}; echo "___END___"; else echo "___MISSING___${p}___"; fi`,
    )
    .join("\n")}
echo "___FETCH_DONE___"`;
  const execPartial = { remoteScript: script, timeoutMs, stdoutLimit: 0 as const };
  const res = opts?.sshTarget
    ? await execSshWithMgmtTunnelFallback(sshExec, opts.sshTarget, execPartial)
    : await sshExec({ ...conn, ...execPartial });
  if (res.code !== 0) {
    throw new Error(
      `remote file fetch SSH exit ${res.code}${res.stderr?.trim() ? `: ${res.stderr.trim().slice(0, 400)}` : ""}`,
    );
  }
  if (!res.stdout.includes("___FETCH_DONE___")) {
    throw new Error("remote file fetch incomplete: missing ___FETCH_DONE___ sentinel (truncated SSH capture?)");
  }
  const require = new Set(opts?.requirePaths ?? []);
  for (const p of paths) {
    if (res.stdout.includes(`___MISSING___${p}___`)) {
      if (require.has(p)) {
        throw new Error(`remote file missing on host: ${p}`);
      }
      continue;
    }
    if (!res.stdout.includes(`___FILE___${p}___`)) {
      throw new Error(`remote file fetch incomplete for ${p}: missing file marker`);
    }
  }
  return parseFetchedFileMap(res.stdout, paths, opts);
}

/** Lists a shell glob on the remote host and fetches each regular file. */
export async function fetchRemoteGlobFiles(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential },
  globPattern: string,
  timeoutMs = 120_000,
  opts?: { sshTarget?: ProfileSshTarget },
): Promise<Record<string, string>> {
  const listScript = `set -euo pipefail
shopt -s nullglob
files=( ${globPattern} )
for p in "\${files[@]}"; do
  echo "$p"
done
echo "___LIST_DONE___"`;
  const listExec = { remoteScript: listScript, timeoutMs, stdoutLimit: 0 as const };
  const listRes = opts?.sshTarget
    ? await execSshWithMgmtTunnelFallback(sshExec, opts.sshTarget, listExec)
    : await sshExec({ ...conn, ...listExec });
  if (listRes.code !== 0) {
    throw new Error(`remote glob list SSH exit ${listRes.code}`);
  }
  const paths = listRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l !== "___LIST_DONE___" && l.startsWith("/"));
  if (paths.length === 0) return {};
  return fetchRemoteFiles(sshExec, conn, paths, timeoutMs, opts);
}

/** Per-path SSH fetch results for relay docker e2e diagnostics. */
export async function diagnoseRemoteFileFetches(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential },
  paths: readonly string[],
  timeoutMs = 120_000,
): Promise<RemoteFileFetchPathResult[]> {
  const results: RemoteFileFetchPathResult[] = [];
  for (const p of paths) {
    const quoted = shellQuotePath(p);
    const script = `if [ -f ${quoted} ]; then echo "___FILE___${p}___"; bytes=$(wc -c < ${quoted} | tr -d ' \\n'); echo "___BYTES___\${bytes}___"; cat ${quoted}; echo "___END___"; else echo "___MISSING___${p}___"; fi`;
    const res = await sshExec({ ...conn, remoteScript: script, timeoutMs, stdoutLimit: 0 });
    const stdout = res.stdout;
    const stderrSnippet = res.stderr.trim().slice(0, 400);
    const stdoutHead = stdout.slice(0, 400);
    if (stdout.includes(`___MISSING___${p}___`)) {
      results.push({
        path: p,
        ok: false,
        code: res.code,
        stderrSnippet,
        stdoutLen: stdout.length,
        stdoutHead,
        error: "not a regular file on host",
      });
      continue;
    }
    try {
      const one = parseFetchedFileMap(stdout, [p], { requirePaths: [p] });
      const body = one[p] ?? "";
      results.push({
        path: p,
        ok: body.length > 0,
        bytes: Buffer.byteLength(body, "utf8"),
        code: res.code,
        stderrSnippet,
        stdoutLen: stdout.length,
        stdoutHead,
        error: body.length > 0 ? undefined : "fetch parsed empty body",
      });
    } catch (e) {
      results.push({
        path: p,
        ok: false,
        code: res.code,
        stderrSnippet,
        stdoutLen: stdout.length,
        stdoutHead,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return results;
}