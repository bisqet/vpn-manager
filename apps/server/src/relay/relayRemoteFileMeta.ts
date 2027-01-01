import type { SshExecFn } from "../vpn/sshExec";

function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export type RemoteFileMeta = { mode: number; owner: string };

export async function fetchRemoteFileMeta(
  sshExec: SshExecFn,
  conn: { host: string; port: number; user: string; credential: import("../vpn/sshCredential").DecodedSshCredential },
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

export function effectiveRelaySftpFileMode(
  remotePath: string,
  content: string,
  existingMode?: number,
): number {
  const policyMode = defaultRelaySecretFileMode(remotePath);
  if (policyMode === 0o600) return 0o600;
  if (existingMode != null) return existingMode;
  if (remotePath.endsWith(".sh") || remotePath.endsWith(".py")) return 0o755;
  if (
    (remotePath.startsWith("/usr/local/bin/") || remotePath.startsWith("/usr/local/sbin/")) &&
    content.startsWith("#!")
  ) {
    return 0o755;
  }
  return policyMode;
}

export function defaultRelaySecretFileMode(remotePath: string): number {
  if (remotePath.includes("synckey")) return 0o600;
  if (remotePath.includes("subs-users.json")) return 0o600;
  if (remotePath.endsWith("amneziawg.conf")) return 0o600;
  if (/rathole.*\.toml$/i.test(remotePath)) return 0o600;
  if (/\/fast(\.|$)/.test(remotePath) && remotePath.endsWith(".json")) return 0o600;
  if (remotePath.includes("/opt/vpn-manager/test-hy2") && remotePath.endsWith(".yaml")) return 0o600;
  if (remotePath.includes("tuic") && remotePath.endsWith(".json")) return 0o600;
  if (remotePath.includes("/entry/tls/")) return 0o600;
  if (remotePath.includes("/sidecars/") && remotePath.includes("/entry/") && (remotePath.endsWith(".yaml") || remotePath.endsWith(".json") || remotePath.endsWith(".key"))) {
    return 0o600;
  }
  return 0o644;
}