export type HttpsListenManifestEntry = {
  file: string;
  original: string;
};

export function serializeHttpsMoveManifest(entries: HttpsListenManifestEntry[]): string {
  return `${entries.map((e) => `${e.file}\t${e.original}`).join("\n")}\n`;
}

export function parseHttpsMoveManifest(raw: string): HttpsListenManifestEntry[] {
  return raw
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab < 0) throw new Error(`invalid https-move manifest line: ${line}`);
      return { file: line.slice(0, tab), original: line.slice(tab + 1) };
    });
}

export const LISTEN_LINE_RE = /^(\s*)listen\s+(\[::\]:)?443\s+ssl([^;]*);(.*)$/;

export function loopbackListenLineFromOriginal(
  originalTrimmed: string,
  backendPort: number,
  withProxyProtocol = true,
): string | null {
  const m = LISTEN_LINE_RE.exec(originalTrimmed.trim());
  if (!m) return null;
  const indent = m[1] ?? "";
  const v6 = Boolean(m[2]);
  const rest = m[3] ?? "";
  const tail = m[4] ?? "";
  return loopbackListen(indent, v6, backendPort, rest, withProxyProtocol) + tail;
}

function loopbackListen(
  indent: string,
  v6: boolean,
  backendPort: number,
  rest: string,
  withProxyProtocol: boolean,
): string {
  const host = v6 ? "[::1]" : "127.0.0.1";
  const proxy = withProxyProtocol ? " proxy_protocol" : "";
  return `${indent}listen ${host}:${backendPort} ssl${rest}${proxy};`;
}

/** Rewrite public :443 http listens to loopback backend (idempotent when already on backendPort). */
export function rewriteNginxHttpsListensToBackend(
  content: string,
  backendPort: number,
  opts?: { withProxyProtocol?: boolean; realIpDirectives?: boolean },
): { content: string; changed: boolean; manifest: HttpsListenManifestEntry[] } {
  const withProxyProtocol = opts?.withProxyProtocol ?? true;
  const manifest: HttpsListenManifestEntry[] = [];
  let changed = false;

  const lines = content.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const m = LISTEN_LINE_RE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const indent = m[1] ?? "";
    const v6 = Boolean(m[2]);
    const rest = m[3] ?? "";
    const tail = m[4] ?? "";
    if (line.includes(`127.0.0.1:${backendPort}`) || line.includes(`[::1]:${backendPort}`)) {
      out.push(line);
      continue;
    }
    manifest.push({ file: "", original: line.trim() });
    changed = true;
    out.push(loopbackListen(indent, v6, backendPort, rest, withProxyProtocol) + tail);
  }

  let body = out.join("\n");
  if (opts?.realIpDirectives && changed && !body.includes("real_ip_header proxy_protocol")) {
    body = `set_real_ip_from 127.0.0.1;\nset_real_ip_from ::1;\nreal_ip_header proxy_protocol;\n${body}`;
    changed = true;
  }
  return { content: body, changed, manifest };
}

export function restoreNginxHttpsListensFromManifest(
  fileContent: string,
  entriesForFile: HttpsListenManifestEntry[],
  backendPort: number,
): string {
  let content = fileContent;
  for (const entry of entriesForFile) {
    const m = LISTEN_LINE_RE.exec(entry.original);
    if (!m) continue;
    const indent = m[1] ?? "";
    const v6 = Boolean(m[2]);
    const rest = m[3] ?? "";
    const loopback = loopbackListen(indent, v6, backendPort, rest, true);
    if (content.includes(loopback)) {
      content = content.replace(loopback, entry.original);
    }
  }
  return content;
}