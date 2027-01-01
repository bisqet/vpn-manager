import type { Database } from "bun:sqlite";
import type { SshExecFn } from "../../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import { normalizeSniHostname } from "./hostname";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderExitDestProbeScript(sni: string): string {
  const host = shellQuote(normalizeSniHostname(sni));
  return `set -euo pipefail
_sni443_dest_x509=$(openssl s_client -connect ${host}:443 -servername ${host} -tls1_3 -alpn h2 </dev/null 2>/dev/null | openssl x509 -noout -checkhost ${host} 2>/dev/null || true)
if printf '%s\\n' "$_sni443_dest_x509" | grep -F ' does match ' >/dev/null; then
  echo DEST_PROBE_OK=1
else
  echo DEST_PROBE_FAIL=1
fi
`;
}

export function parseDestProbeStdout(stdout: string): boolean {
  return stdout.includes("DEST_PROBE_OK=1");
}

export function getCachedDestProbeOk(db: Database, sni: string): boolean | null {
  const row = db
    .query<{ ok: number; checked_at: string }, [string]>(
      "SELECT ok, checked_at FROM sni443_dest_probe_cache WHERE sni = ?",
    )
    .get(normalizeSniHostname(sni));
  if (!row) return null;
  const at = Date.parse(row.checked_at);
  if (!Number.isFinite(at) || Date.now() - at > CACHE_TTL_MS) return null;
  return row.ok === 1;
}

export function setCachedDestProbe(db: Database, sni: string, ok: boolean): void {
  db.query(
    `INSERT INTO sni443_dest_probe_cache (sni, ok, checked_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(sni) DO UPDATE SET ok = excluded.ok, checked_at = excluded.checked_at`,
  ).run(normalizeSniHostname(sni), ok ? 1 : 0);
}

export async function probeDestFromExitHost(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
  sni: string;
}): Promise<boolean> {
  const sni = normalizeSniHostname(opts.sni);
  const cached = getCachedDestProbeOk(opts.db, sni);
  if (cached != null) return cached;

  const profile = opts.db
    .query<
      {
        label: string | null;
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >(
      `SELECT label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
       FROM vpn_profiles WHERE id = ?`,
    )
    .get(opts.exitProfileId);
  if (!profile?.ssh_password_ciphertext || !profile.ssh_password_nonce) {
    return false;
  }
  const credential = await decryptSshCredential(
    opts.masterKey,
    profile.ssh_password_ciphertext,
    profile.ssh_password_nonce,
  );
  const endpoint = await resolveProfileSshEndpoint(opts.db, opts.exitProfileId, {
    host: profile.host,
    port: profile.ssh_port,
  });
  const target = buildProfileSshTarget(endpoint, {
    host: profile.host,
    port: profile.ssh_port,
    user: profile.ssh_user,
    credential,
  });
  const run = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
    remoteScript: renderExitDestProbeScript(sni),
    timeoutMs: 30_000,
  });
  const ok = run.code === 0 && parseDestProbeStdout(run.stdout);
  setCachedDestProbe(opts.db, sni, ok);
  return ok;
}