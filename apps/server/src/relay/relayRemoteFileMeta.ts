import type { SshExecFn } from "../vpn/sshExec";

function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export type RemoteFileMeta = { mode: number; owner: string };

export async function fetchRemoteFileMeta(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; password: string },
  paths: readonly string[],
  timeoutMs = 60_000,
): Promise<Record<string, RemoteFileMeta>> {
  const script = paths
    .map(
      (p) =>
        `if [ -e ${shellQuotePath(p)} ]; then echo "___META___${p}___"; stat -c '%a %u:%g' ${shellQuotePath(p)}; echo "___METAEND___"; fi`,
    )
    .join("\n");
  const res = await sshExec({ ...conn, remoteScript: script, timeoutMs, stdoutLimit: 0 });
  const out: Record<string, RemoteFileMeta> = {};
  for (const p of paths) {
    const start = `___META___${p}___`;
    const i = res.stdout.indexOf(start);
    if (i < 0) continue;
    const j = res.stdout.indexOf("___METAEND___", i);
    if (j < 0) continue;
    const line = res.stdout
      .slice(i + start.length, j)
      .trim()
      .split("\n")
      .find((l) => /^\d+ \d+:\d+$/.test(l.trim()));
    if (!line) continue;
    const [modeOct, owner] = line.trim().split(/\s+/, 2);
    const mode = Number.parseInt(modeOct!, 8);
    if (!Number.isFinite(mode) || !owner) continue;
    out[p] = { mode, owner };
  }
  return out;
}

export function defaultRelaySecretFileMode(remotePath: string): number {
  if (remotePath.includes("synckey")) return 0o600;
  if (remotePath.includes("subs-users.json")) return 0o600;
  if (remotePath.endsWith("amneziawg.conf")) return 0o600;
  if (/rathole.*\.toml$/i.test(remotePath)) return 0o600;
  if (/\/fast(\.|$)/.test(remotePath) && remotePath.endsWith(".json")) return 0o600;
  if (remotePath.includes("/opt/vpn-manager/test-hy2") && remotePath.endsWith(".yaml")) return 0o600;
  if (remotePath.includes("/opt/vpn-manager/test-tuic") && remotePath.endsWith(".json")) return 0o600;
  return 0o644;
}