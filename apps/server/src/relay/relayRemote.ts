import type { SshExecFn } from "../vpn/sshExec";

export async function fetchRemoteFiles(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; password: string },
  paths: readonly string[],
  timeoutMs = 120_000,
): Promise<Record<string, string>> {
  const script = paths
    .map(
      (p) =>
        `if [ -f '${p}' ]; then echo "___FILE___${p}___"; cat '${p}'; echo "___END___"; fi`,
    )
    .join("\n");
  const res = await sshExec({ ...conn, remoteScript: script, timeoutMs });
  const out: Record<string, string> = {};
  for (const p of paths) {
    const start = `___FILE___${p}___`;
    const i = res.stdout.indexOf(start);
    if (i < 0) continue;
    const j = res.stdout.indexOf("___END___", i);
    if (j < 0) continue;
    out[p] = res.stdout.slice(i + start.length, j).trimStart();
  }
  return out;
}