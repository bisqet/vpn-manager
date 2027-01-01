import { LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS } from "./tier2Reuse";
import type { RelayPairConfig } from "../types";
import { resolveTier2TlsPlan } from "../xrayTieredBackbone/tier2Domain";
import {
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "../xrayTieredBackbone/constants";
import type { SshExecFn } from "../../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import type { Database } from "bun:sqlite";
import { fetchRemoteFiles } from "../relayRemote";

export type ParsedLegacyTier2Vhost = {
  serverName: string;
  certPath: string;
  keyPath: string;
  listenPorts: number[];
  proxyUpstreamPorts: number[];
};

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseListenPorts(line: string): number[] {
  const ports: number[] = [];
  for (const m of line.matchAll(/\blisten\s+(?:\[::\]:|\[[0-9a-f:]+\]:|0\.0\.0\.0:)?(\d+)/gi)) {
    ports.push(Number(m[1]));
  }
  return ports;
}

/** Fixture-shaped legacy tier2 vhost for tests and dry-run mocks. */
export function sampleLegacyTier2NginxConf(domain: string): string {
  return `server {
  listen 2083 ssl;
  listen [::]:2083 ssl;
  server_name ${domain};
  ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:12083;
  }
}
`;
}

/** Read-only parse of legacy tier2 nginx vhost (:2083 / :12083 backend). */
export function parseLegacyTier2NginxForReuse(contents: string): ParsedLegacyTier2Vhost | null {
  const serverName =
    contents.match(/^\s*server_name\s+([^;]+);/m)?.[1]?.trim().split(/\s+/)[0] ?? null;
  const certPath = contents.match(/^\s*ssl_certificate\s+([^;]+);/m)?.[1]?.trim();
  const keyPath = contents.match(/^\s*ssl_certificate_key\s+([^;]+);/m)?.[1]?.trim();
  if (!serverName || !certPath || !keyPath) return null;

  const listenPorts: number[] = [];
  const proxyUpstreamPorts: number[] = [];
  for (const line of contents.split("\n")) {
    if (/^\s*listen\b/i.test(line)) listenPorts.push(...parseListenPorts(line));
    for (const m of line.matchAll(/(?:proxy_pass|upstream)\s+[^;]*:(\d+)/gi)) {
      proxyUpstreamPorts.push(Number(m[1]));
    }
    for (const m of line.matchAll(/127\.0\.0\.1:(\d+)/g)) {
      proxyUpstreamPorts.push(Number(m[1]));
    }
  }

  if (!listenPorts.includes(TIER2_XHTTP_TLS_PORT)) return null;
  if (!proxyUpstreamPorts.includes(TIER2_XHTTP_INTERNAL_PORT)) return null;

  return {
    serverName: stripQuotes(serverName),
    certPath: stripQuotes(certPath),
    keyPath: stripQuotes(keyPath),
    listenPorts,
    proxyUpstreamPorts,
  };
}

export function mergeLegacyReuseBackboneTls(
  config: RelayPairConfig,
  parsed: ParsedLegacyTier2Vhost,
): RelayPairConfig {
  const plan = resolveTier2TlsPlan(config);
  const domain = plan?.domain ?? parsed.serverName;
  if (plan && plan.domain !== parsed.serverName) {
    throw new Error(
      `legacy tier2 vhost server_name ${parsed.serverName} does not match pair TLS name ${plan.domain}`,
    );
  }
  const checkedAt = new Date().toISOString();
  return {
    ...config,
    backboneTls: { domain, available: true, checkedAt },
    sidecarTls: {
      ...config.sidecarTls,
      verified: true,
      domain,
      certPath: parsed.certPath,
      keyPath: parsed.keyPath,
    },
  };
}

export async function fetchLegacyTier2NginxOnExit(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
}): Promise<string> {
  const p = opts.db
    .query<
      {
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
    )
    .get(opts.exitProfileId)!;
  const cred = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(opts.db, opts.exitProfileId, { host: p.host, port: p.ssh_port });
  const target = buildProfileSshTarget(
    endpoint,
    { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
    { timeoutMs: 120_000 },
  );
  const conn = {
    host: p.host,
    port: p.ssh_port,
    user: p.ssh_user,
    credential: cred,
  };
  const paths = [...LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS];
  try {
    const files = await fetchRemoteFiles(opts.sshExec, conn, paths, 120_000, { sshTarget: target });
    for (const path of paths) {
      const body = files[path]?.trim();
      if (body) return body;
    }
  } catch {
    // fall through to shell probe
  }
  const script = `#!/bin/bash
set -euo pipefail
for f in ${paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ")}; do
  if [ -f "$f" ]; then cat "$f"; exit 0; fi
done
echo "legacy tier2 nginx vhost not found" >&2
exit 1
`;
  const res = await execSshWithMgmtTunnelFallback(opts.sshExec, target, { remoteScript: script, timeoutMs: 120_000 });
  if (res.code !== 0 || !res.stdout?.trim()) {
    throw new Error("legacy tier2 nginx vhost not found on exit host");
  }
  return res.stdout;
}

export async function deriveLegacyReuseBackboneTlsOnExit(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  config: RelayPairConfig;
  sshExec: SshExecFn;
}): Promise<RelayPairConfig> {
  const nginx = await fetchLegacyTier2NginxOnExit({
    db: opts.db,
    masterKey: opts.masterKey,
    exitProfileId: opts.exitProfileId,
    sshExec: opts.sshExec,
  });
  const parsed = parseLegacyTier2NginxForReuse(nginx);
  if (!parsed) {
    throw new Error("could not parse legacy tier2 nginx vhost (expected :2083 and :12083 backend)");
  }
  return mergeLegacyReuseBackboneTls(opts.config, parsed);
}