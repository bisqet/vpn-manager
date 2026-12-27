import { renderCdnNginxLocationSnippet } from "./mgmtTunnelConfig";
import { defaultLocalExec } from "./mgmtTunnelPortalApply";

export const MGMT_TUNNEL_NGINX_BEGIN = "# BEGIN VPN_MANAGER_MGMT_TUNNEL";
export const MGMT_TUNNEL_NGINX_END = "# END VPN_MANAGER_MGMT_TUNNEL";
export const MGMT_TUNNEL_NGINX_SNIPPET_PATH = "/etc/nginx/snippets/vpn-manager-mgmt-tunnel.conf";

export const MGMT_TUNNEL_NGINX_VHOST_CANDIDATES = [
  "/etc/nginx/sites-enabled/*",
  "/etc/nginx/conf.d/*.conf",
] as const;

export type NginxApplyResult = {
  nginxConfigured: boolean;
  nginxError?: string;
};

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

export function serverBlockListensOn443(block: string): boolean {
  return /\blisten\s+[^;]*\b443\b/m.test(block);
}

export function upsertMgmtTunnelIncludeInVhost(vhostContent: string): string {
  const includeInner = buildMgmtTunnelNginxIncludeLines();
  const markedBegin = `    ${MGMT_TUNNEL_NGINX_BEGIN}`;
  const markedEnd = `    ${MGMT_TUNNEL_NGINX_END}`;
  if (vhostContent.includes(MGMT_TUNNEL_NGINX_BEGIN)) {
    return upsertMarkedBlock(vhostContent, markedBegin, markedEnd, includeInner);
  }

  const ranges = findServerBlockRanges(vhostContent);
  const target = ranges.find((r) => serverBlockListensOn443(vhostContent.slice(r.start, r.end)));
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
    if (!serverBlockListensOn443(file.content)) continue;
    const next = upsertMgmtTunnelIncludeInVhost(file.content);
    if (next !== file.content) {
      patches.push({ path: file.path, previousContent: file.content, nextContent: next });
    }
  }
  return patches;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderMgmtTunnelNginxApplyScript(args: {
  snippetFileContent: string;
  patches: ReadonlyArray<{ path: string; nextContent: string; previousContent: string }>;
}): string {
  const backupStamp = "vpn-manager-mgmt-nginx";
  const patchWrites = args.patches
    .map((p) => {
      const pathQ = shellQuote(p.path);
      return `cp ${pathQ} ${pathQ}.${backupStamp}.bak
cat > ${pathQ} <<'VPN_MANAGER_NGINX_VHOST_EOF'
${p.nextContent}
VPN_MANAGER_NGINX_VHOST_EOF`;
    })
    .join("\n");

  const restorePatches = args.patches
    .map((p) => {
      const pathQ = shellQuote(p.path);
      return `if [ -f ${pathQ}.${backupStamp}.bak ]; then
  mv ${pathQ}.${backupStamp}.bak ${pathQ}
else
  rm -f ${pathQ}
fi`;
    })
    .join("\n");

  return `set -euo pipefail

if ! command -v nginx >/dev/null 2>&1; then
  echo "nginx is not installed on this panel server" >&2
  exit 2
fi

install -d -m 755 /etc/nginx/snippets
SNIPPET_PATH=${shellQuote(MGMT_TUNNEL_NGINX_SNIPPET_PATH)}
SNIPPET_BACKUP="$SNIPPET_PATH.${backupStamp}.bak"
if [ -f "$SNIPPET_PATH" ]; then
  cp "$SNIPPET_PATH" "$SNIPPET_BACKUP"
fi

cat > "$SNIPPET_PATH" <<'VPN_MANAGER_NGINX_SNIPPET_EOF'
${args.snippetFileContent}
VPN_MANAGER_NGINX_SNIPPET_EOF

rollback() {
  if [ -f "$SNIPPET_BACKUP" ]; then
    mv "$SNIPPET_BACKUP" "$SNIPPET_PATH"
  else
    rm -f "$SNIPPET_PATH"
  fi
${restorePatches}
}

trap rollback ERR

${patchWrites || "# no vhost patches required"}

NGINX_TEST_OUTPUT="$(nginx -t 2>&1)" || {
  echo "$NGINX_TEST_OUTPUT" >&2
  rollback
  trap - ERR
  echo "nginx -t failed after vpn-manager mgmt tunnel update" >&2
  exit 1
}

trap - ERR
rm -f "$SNIPPET_BACKUP" ${args.patches.map((p) => `${shellQuote(p.path)}.${backupStamp}.bak`).join(" ") || '""'}

if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx
elif nginx -s reload 2>/dev/null; then
  :
else
  echo "nginx reloaded (or reload skipped — nginx may not be running)" >&2
fi
`;
}

export type DiscoverNginxVhostFilesResult =
  | { ok: true; paths: string[] }
  | { ok: false; code: number; stdout: string; stderr: string };

export async function discoverNginxVhostFiles(
  exec: LocalExecFn,
): Promise<DiscoverNginxVhostFilesResult> {
  const res = await exec(`
shopt -s nullglob
for pattern in ${MGMT_TUNNEL_NGINX_VHOST_CANDIDATES.map((p) => shellQuote(p)).join(" ")}; do
  for f in $pattern; do
    if [ -f "$f" ]; then echo "$f"; fi
  done
done
`);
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
}): Promise<NginxApplyResult> {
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
    const markedAlready = files.some((f) => f.content.includes(MGMT_TUNNEL_NGINX_BEGIN));

    if (patches.length === 0 && !markedAlready) {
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
    if (res.code === 2) {
      return {
        nginxConfigured: false,
        nginxError: res.stderr.trim() || "nginx is not installed on this panel server",
      };
    }
    if (res.code !== 0) {
      return {
        nginxConfigured: false,
        nginxError: res.stderr.trim() || res.stdout.trim() || `nginx apply exited ${res.code}`,
      };
    }

    return { nginxConfigured: true };
  } catch (err) {
    return {
      nginxConfigured: false,
      nginxError: err instanceof Error ? err.message : String(err),
    };
  }
}