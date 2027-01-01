import { matchListen443SslLine, nginxActiveLine } from "./nginxConfigActive";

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

/** @deprecated prefer LISTEN_443_SSL_RE on {@link nginxActiveLine} — does not ignore comments. */
export const LISTEN_LINE_RE = /^(\s*)listen\s+(\[::\]:)?443(?!\d)\s+ssl([^;]*);(.*)$/;

export function loopbackListenLine(
  originalLine: string,
  backendPort: number,
  withProxyProtocol = true,
): string | null {
  const m = matchListen443SslLine(nginxActiveLine(originalLine));
  if (!m) return null;
  const indent = m[1] ?? "";
  const v6 = Boolean(m[2]);
  const rest = m[3] ?? "";
  const tail = m[4] ?? "";
  const host = v6 ? "[::1]" : "127.0.0.1";
  let sslRest = rest;
  if (withProxyProtocol && !sslRest.includes("proxy_protocol")) {
    sslRest = `${sslRest} proxy_protocol`;
  }
  return `${indent}listen ${host}:${backendPort} ssl${sslRest};${tail}`;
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
    const active = nginxActiveLine(line);
    const m = matchListen443SslLine(active);
    if (!m) {
      out.push(line);
      continue;
    }
    const indent = m[1] ?? "";
    const v6 = Boolean(m[2]);
    const rest = m[3] ?? "";
    const tail = m[4] ?? "";
    if (active.includes(`127.0.0.1:${backendPort}`) || active.includes(`[::1]:${backendPort}`)) {
      out.push(line);
      continue;
    }
    manifest.push({ file: "", original: line.trim() });
    changed = true;
    const migrated =
      loopbackListenLine(line, backendPort, withProxyProtocol) ??
      `${indent}listen ${v6 ? "[::1]" : "127.0.0.1"}:${backendPort} ssl${rest}${withProxyProtocol ? " proxy_protocol" : ""};${tail}`;
    out.push(migrated);
  }

  let body = out.join("\n");
  if (opts?.realIpDirectives && changed && !body.includes("real_ip_header proxy_protocol")) {
    body = `set_real_ip_from 127.0.0.1;\nset_real_ip_from ::1;\nreal_ip_header proxy_protocol;\n${body}`;
    changed = true;
  }
  return { content: body, changed, manifest };
}

/** Remove proxy_protocol real_ip directives added during https migrate. */
export function stripNginxProxyProtocolRealIp(content: string): string {
  const drop = new Set([
    "set_real_ip_from 127.0.0.1;",
    "set_real_ip_from ::1;",
    "real_ip_header proxy_protocol;",
  ]);
  return content
    .split("\n")
    .filter((line) => {
      const s = line.trim();
      if (drop.has(s)) return false;
      if (s.startsWith("set_real_ip_from ") && s.endsWith(";")) return false;
      return s !== "real_ip_header proxy_protocol;";
    })
    .join("\n");
}

export function restoreNginxHttpsListensFromManifest(
  fileContent: string,
  entriesForFile: HttpsListenManifestEntry[],
  backendPort: number,
): string {
  let content = fileContent;
  for (const entry of entriesForFile) {
    const orig =
      entry.original.trim().endsWith(";") ? entry.original.trim() : `${entry.original.trim()};`;
    const loopback = loopbackListenLine(orig, backendPort, true);
    if (!loopback) continue;
    if (content.includes(loopback)) {
      content = content.replace(loopback, orig);
      continue;
    }
    const withoutProxy = loopbackListenLine(orig, backendPort, false);
    if (withoutProxy && content.includes(withoutProxy)) {
      content = content.replace(withoutProxy, orig);
    }
  }
  return content;
}