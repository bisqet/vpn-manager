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
    backboneTls: {
      domain,
      available: true,
      checkedAt,
      certPath: parsed.certPath,
      keyPath: parsed.keyPath,
    },
  };
}

const MAX_NGINX_INCLUDE_DEPTH = 5;

function nginxIncludePaths(content: string): string[] {
  const paths: string[] = [];
  for (const m of content.matchAll(/^\s*include\s+([^;]+);/gm)) {
    const raw = stripQuotes(m[1]!.trim());
    if (raw.includes("*") || raw.includes("?")) {
      throw new Error(`legacy tier2 nginx glob includes are not supported: ${raw}`);
    }
    paths.push(raw);
  }
  return paths;
}

/** Resolve simple `include /path` directives (read-only, bounded depth). */
export function expandNginxIncludesForParse(
  entryPath: string,
  content: string,
  readFile: (absPath: string) => string | null,
  depth = 0,
  chain: string[] = [],
): string {
  if (depth > MAX_NGINX_INCLUDE_DEPTH) {
    throw new Error(`legacy tier2 nginx include depth exceeded at ${entryPath}`);
  }
  const included: string[] = [];
  for (const inc of nginxIncludePaths(content)) {
    if (chain.includes(inc)) {
      throw new Error(`legacy tier2 nginx include cycle: ${inc} (via ${entryPath})`);
    }
    const body = readFile(inc);
    if (body == null) {
      throw new Error(`legacy tier2 nginx include not found: ${inc} (from ${entryPath})`);
    }
    included.push(
      expandNginxIncludesForParse(inc, body, readFile, depth + 1, [...chain, entryPath]),
    );
  }
  if (included.length === 0) return content;
  return `${content}\n${included.join("\n")}`;
}

export function parseLegacyTier2NginxFromResolvedRoots(
  roots: { path: string; content: string }[],
  readFile: (absPath: string) => string | null,
): { parsed: ParsedLegacyTier2Vhost; resolvedFrom: string } {
  const checked: string[] = [];
  for (const root of roots) {
    checked.push(root.path);
    let text: string;
    try {
      text = expandNginxIncludesForParse(root.path, root.content, readFile);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`${msg} (while parsing ${root.path})`);
    }
    const parsed = parseLegacyTier2NginxForReuse(text);
    if (parsed) return { parsed, resolvedFrom: root.path };
  }
  throw new Error(
    `legacy tier2 nginx: no :${TIER2_XHTTP_TLS_PORT} listener with :${TIER2_XHTTP_INTERNAL_PORT} backend (checked: ${checked.join(", ")})`,
  );
}

type ExitSshConn = {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
};

async function exitSshContext(opts: ExitSshConn) {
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
  const conn = { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred };
  return { conn, target };
}

function missingNginxIncludes(fileMap: Record<string, string>): string[] {
  const readFile = (absPath: string): string | null => fileMap[absPath]?.trim() ?? null;
  const pending = Object.values(fileMap).filter((b) => b?.trim());
  const seenInc = new Set<string>();
  const missing = new Set<string>();
  while (pending.length > 0) {
    const content = pending.pop()!;
    for (const inc of nginxIncludePaths(content)) {
      if (seenInc.has(inc)) continue;
      seenInc.add(inc);
      const body = readFile(inc);
      if (body) pending.push(body);
      else missing.add(inc);
    }
  }
  return [...missing];
}

async function resolveLegacyTier2VhostOnExit(
  opts: ExitSshConn,
): Promise<{ parsed: ParsedLegacyTier2Vhost; resolvedFrom: string }> {
  const paths = [...LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS];
  const { conn, target } = await exitSshContext(opts);
  const fileMap: Record<string, string> = {};
  try {
    Object.assign(fileMap, await fetchRemoteFiles(opts.sshExec, conn, paths, 120_000, { sshTarget: target }));
  } catch {
    // shell probe below
  }
  if (!paths.some((path) => fileMap[path]?.trim())) {
    const script = `#!/bin/bash
set -euo pipefail
for f in ${paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ")}; do
  if [ -f "$f" ]; then cat "$f"; exit 0; fi
done
echo "legacy tier2 nginx vhost not found" >&2
exit 1
`;
    const res = await execSshWithMgmtTunnelFallback(opts.sshExec, target, {
      remoteScript: script,
      timeoutMs: 120_000,
      stdoutLimit: 0,
    });
    if (res.code !== 0 || !res.stdout?.trim()) {
      throw new Error(`legacy tier2 nginx vhost not found on exit host (checked: ${paths.join(", ")})`);
    }
    fileMap[paths[0]!] = res.stdout;
  }
  const readFile = (absPath: string): string | null => fileMap[absPath]?.trim() ?? null;
  const roots = paths.filter((path) => readFile(path)).map((path) => ({ path, content: readFile(path)! }));
  for (let round = 0; round < MAX_NGINX_INCLUDE_DEPTH; round++) {
    const missing = missingNginxIncludes(fileMap);
    if (missing.length === 0) break;
    Object.assign(fileMap, await fetchRemoteFiles(opts.sshExec, conn, missing, 120_000, { sshTarget: target }));
  }
  return parseLegacyTier2NginxFromResolvedRoots(roots, readFile);
}

export async function parseLegacyTier2VhostOnExitForDryRun(
  opts: ExitSshConn,
): Promise<{ parsed: ParsedLegacyTier2Vhost; resolvedFrom: string; domain: string }> {
  const { parsed, resolvedFrom } = await resolveLegacyTier2VhostOnExit(opts);
  return { parsed, resolvedFrom, domain: parsed.serverName };
}

export async function deriveLegacyReuseBackboneTlsOnExit(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  config: RelayPairConfig;
  sshExec: SshExecFn;
}): Promise<RelayPairConfig> {
  const { parsed } = await resolveLegacyTier2VhostOnExit(opts);
  return mergeLegacyReuseBackboneTls(opts.config, parsed);
}