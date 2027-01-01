import { renderCdnNginxLocationSnippet } from "./mgmtTunnelConfig";
import { defaultLocalExec } from "./mgmtTunnelPortalApply";
import {
  parseNginxApplyScriptOutcome,
  renderDiscoverNginxVhostFilesShell,
  renderVpnManagerNginxTransactionalApplyScript,
  serverBlockListensOnHttpsPort,
  shellQuote,
  type NginxApplyOutcome,
} from "../nginx/vpnManagerNginx";

export const MGMT_TUNNEL_NGINX_BEGIN = "# BEGIN VPN_MANAGER_MGMT_TUNNEL";
export const MGMT_TUNNEL_NGINX_END = "# END VPN_MANAGER_MGMT_TUNNEL";
export const MGMT_TUNNEL_NGINX_SNIPPET_PATH = "/etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf";

export const MGMT_TUNNEL_NGINX_VHOST_CANDIDATES = [
  "/etc/nginx/sites-enabled/*",
  "/etc/nginx/conf.d/*.conf",
] as const;

export type { NginxApplyOutcome };

export type LocalExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type LocalExecFn = (script: string) => Promise<LocalExecResult>;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildMgmtTunnelNginxSnippetFile(locationSnippet: string): string {
  const body = locationSnippet.trimEnd();
  return `${MGMT_TUNNEL_NGINX_BEGIN}
${body}
${MGMT_TUNNEL_NGINX_END}
`;
}

export function buildMgmtTunnelNginxIncludeLines(): string {
  return `    include ${MGMT_TUNNEL_NGINX_SNIPPET_PATH};`;
}

export function upsertMarkedBlock(
  source: string,
  begin: string,
  end: string,
  inner: string,
): string {
  const block = `${begin}\n${inner.trimEnd()}\n${end}`;
  const pattern = new RegExp(
    `${escapeRegExp(begin)}[\\s\\S]*?${escapeRegExp(end)}`,
    "m",
  );
  if (pattern.test(source)) {
    return source.replace(pattern, block);
  }
  return `${source.trimEnd()}\n${block}\n`;
}

/** Replace a marked block regardless of indentation on the marker lines. */
export function upsertMarkedBlockAnyIndent(
  source: string,
  beginMarker: string,
  endMarker: string,
  inner: string,
): string {
  const pattern = new RegExp(
    `^[ \\t]*${escapeRegExp(beginMarker)}[ \\t]*\\n[\\s\\S]*?^[ \\t]*${escapeRegExp(endMarker)}[ \\t]*$`,
    "gm",
  );
  const indentMatch = source.match(
    new RegExp(`^([ \\t]*)${escapeRegExp(beginMarker)}[ \\t]*$`, "m"),
  );
  const indent = indentMatch?.[1] ?? "    ";
  const block = `${indent}${beginMarker}\n${inner.trimEnd()}\n${indent}${endMarker}`;
  if (pattern.test(source)) {
    return source.replace(pattern, block);
  }
  return `${source.trimEnd()}\n${block}\n`;
}

export function findServerBlockRanges(content: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < content.length) {
    const match = content.slice(i).match(/\bserver\s*\{/);
    if (!match || match.index == null) break;
    const openBrace = i + match.index + match[0].length - 1;
    let depth = 0;
    let j = openBrace;
    for (; j < content.length; j++) {
      const ch = content[j];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          ranges.push({ start: i + match.index, end: j + 1 });
          i = j + 1;
          break;
        }
      }
    }
    if (j >= content.length) break;
  }
  return ranges;
}

/** @deprecated Use serverBlockListensOnHttpsPort from nginx/vpnManagerNginx */
export function serverBlockListensOn443(block: string): boolean {
  return serverBlockListensOnHttpsPort(block);
}

export function upsertMgmtTunnelIncludeInVhost(vhostContent: string): string {
  const includeInner = buildMgmtTunnelNginxIncludeLines();
  if (vhostContent.includes(MGMT_TUNNEL_NGINX_BEGIN)) {
    return upsertMarkedBlockAnyIndent(
      vhostContent,
      MGMT_TUNNEL_NGINX_BEGIN,
      MGMT_TUNNEL_NGINX_END,
      includeInner,
    );
  }

  const ranges = findServerBlockRanges(vhostContent);
  const target = ranges.find((r) =>
    serverBlockListensOnHttpsPort(vhostContent.slice(r.start, r.end)),
  );
  if (!target) {
    return vhostContent;
  }

  const block = vhostContent.slice(target.start, target.end);
  const insert = `\n    ${MGMT_TUNNEL_NGINX_BEGIN}\n${includeInner}\n    ${MGMT_TUNNEL_NGINX_END}\n`;
  const closeIdx = block.lastIndexOf("}");
  if (closeIdx < 0) return vhostContent;

  const patchedBlock = `${block.slice(0, closeIdx)}${insert}${block.slice(closeIdx)}`;
  return vhostContent.slice(0, target.start) + patchedBlock + vhostContent.slice(target.end);
}

export type PlannedNginxVhostPatch = {
  path: string;
  previousContent: string;
  nextContent: string;
};

export function planMgmtTunnelNginxVhostPatches(
  files: ReadonlyArray<{ path: string; content: string }>,
): PlannedNginxVhostPatch[] {
  const patches: PlannedNginxVhostPatch[] = [];
  for (const file of files) {
    const ranges = findServerBlockRanges(file.content);
    const hasHttps = ranges.some((r) =>
      serverBlockListensOnHttpsPort(file.content.slice(r.start, r.end)),
    );
    if (!hasHttps) continue;
    const next = upsertMgmtTunnelIncludeInVhost(file.content);
    if (next !== file.content) {
      patches.push({ path: file.path, previousContent: file.content, nextContent: next });
    }
  }
  return patches;
}

export function renderMgmtTunnelNginxApplyScript(args: {
  snippetFileContent: string;
  patches: ReadonlyArray<{ path: string; nextContent: string; previousContent: string }>;
}): string {
  const writes = [
    { path: MGMT_TUNNEL_NGINX_SNIPPET_PATH, content: args.snippetFileContent },
    ...args.patches.map((p) => ({ path: p.path, content: p.nextContent })),
  ];
  return renderVpnManagerNginxTransactionalApplyScript({ writes });
}

export type DiscoverNginxVhostFilesResult =
  | { ok: true; paths: string[] }
  | { ok: false; code: number; stdout: string; stderr: string };

export async function discoverNginxVhostFiles(
  exec: LocalExecFn,
): Promise<DiscoverNginxVhostFilesResult> {
  const res = await exec(renderDiscoverNginxVhostFilesShell(MGMT_TUNNEL_NGINX_VHOST_CANDIDATES));
  if (res.code !== 0) {
    return { ok: false, code: res.code, stdout: res.stdout, stderr: res.stderr };
  }
  const paths = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return { ok: true, paths };
}

function formatExecFailure(prefix: string, res: { code: number; stdout: string; stderr: string }): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  return detail || `${prefix} exited ${res.code}`;
}

export async function applyMgmtTunnelCdnNginx(opts: {
  cdnPath: string;
  originPort: number;
  localExec?: LocalExecFn;
}): Promise<NginxApplyOutcome> {
  const exec = opts.localExec ?? defaultLocalExec;
  const locationSnippet = renderCdnNginxLocationSnippet({
    cdnPath: opts.cdnPath,
    originPort: opts.originPort,
  });
  const snippetFileContent = buildMgmtTunnelNginxSnippetFile(locationSnippet);

  try {
    const discovery = await discoverNginxVhostFiles(exec);
    if (!discovery.ok) {
      return {
        nginxConfigured: false,
        nginxError: formatExecFailure("nginx vhost discovery", discovery),
      };
    }
    const paths = discovery.paths;
    const files: Array<{ path: string; content: string }> = [];
    for (const path of paths) {
      const cat = await exec(`cat ${shellQuote(path)}`);
      if (cat.code !== 0) continue;
      files.push({ path, content: cat.stdout });
    }

    const patches = planMgmtTunnelNginxVhostPatches(files);
    const patchedPaths = new Set(patches.map((p) => p.path));
    for (const file of files) {
      if (patchedPaths.has(file.path)) continue;
      const ranges = findServerBlockRanges(file.content);
      const hasHttps = ranges.some((r) =>
        serverBlockListensOnHttpsPort(file.content.slice(r.start, r.end)),
      );
      if (!hasHttps) continue;
      patches.push({
        path: file.path,
        previousContent: file.content,
        nextContent: file.content,
      });
    }
    const markedAlready = files.some((f) => f.content.includes(MGMT_TUNNEL_NGINX_BEGIN));
    const snippetRes = await exec(`cat ${shellQuote(MGMT_TUNNEL_NGINX_SNIPPET_PATH)} 2>/dev/null || true`);
    const snippetAlready =
      snippetRes.stdout === snippetFileContent ||
      snippetRes.stdout.trimEnd() === snippetFileContent.trimEnd();

    if (patches.length === 0 && !markedAlready && !snippetAlready) {
      return {
        nginxConfigured: false,
        nginxError:
          "Could not find an nginx HTTPS (port 443) server block to update. Add the manual snippet from the setup guide.",
      };
    }

    const script = renderMgmtTunnelNginxApplyScript({
      snippetFileContent,
      patches,
    });
    const res = await exec(script);
    const outcome = parseNginxApplyScriptOutcome(res);
    if (res.code === 2) {
      return {
        nginxConfigured: false,
        nginxError: res.stderr.trim() || "nginx is not installed on this panel server",
      };
    }
    return outcome;
  } catch (err) {
    return {
      nginxConfigured: false,
      nginxError: err instanceof Error ? err.message : String(err),
    };
  }
}