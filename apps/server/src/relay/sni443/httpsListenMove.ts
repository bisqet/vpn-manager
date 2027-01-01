import type { NginxListenSslStyle } from "../../nginx/vpnManagerNginx";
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

/** @deprecated prefer {@link matchListen443SslLine} on {@link nginxActiveLine} — does not ignore comments. */
export const LISTEN_LINE_RE = /^(\s*)listen\s+(\[::\]:)?443(?!\d)\s+ssl([^;]*);(.*)$/;

const LOOPBACK_LISTEN_RE =
  /^(\s*)listen\s+(127\.0\.0\.1|\[::1\]):(\d+)\s+ssl([^;]*);(.*)$/;

export function listenLineHasProxyProtocol(sslExtras: string): boolean {
  return /\bproxy_protocol\b/.test(sslExtras);
}

/** @deprecated Prefer loopbackListenLineFromPublic with style awareness */
export function loopbackListenLine(
  originalLine: string,
  backendPort: number,
  withProxyProtocol = true,
): string | null {
  return loopbackListenLineFromPublic(originalLine, backendPort, withProxyProtocol, {
    modernHttp2Directive: false,
  });
}

export function vhostUsesModernHttp2Directive(content: string): boolean {
  return content.split("\n").some((line) => /^\s*http2\s+on\s*;/.test(nginxActiveLine(line)));
}

export function loopbackListenLineFromPublic(
  originalLine: string,
  backendPort: number,
  withProxyProtocol: boolean,
  opts: { modernHttp2Directive?: boolean },
): string | null {
  const m = matchListen443SslLine(nginxActiveLine(originalLine));
  if (!m) return null;
  const indent = m[1] ?? "";
  const v6 = Boolean(m[2]);
  const rest = (m[3] ?? "").trim();
  const tail = m[4] ?? "";
  const host = v6 ? "[::1]" : "127.0.0.1";
  let sslRest = rest.replace(/\bhttp2\b/g, "").replace(/\s+/g, " ").trim();
  if (opts.modernHttp2Directive) {
    sslRest = sslRest.replace(/\bhttp2\b/g, "").trim();
  }
  if (withProxyProtocol && !listenLineHasProxyProtocol(sslRest)) {
    sslRest = sslRest ? `${sslRest} proxy_protocol` : "proxy_protocol";
  }
  const mid = sslRest ? ` ${sslRest}` : "";
  return `${indent}listen ${host}:${backendPort} ssl${mid};${tail}`;
}

export function renderPublic443ListenPair(
  indent: string,
  style: NginxListenSslStyle,
): [string, string] {
  if (style === "modern_http2_directive") {
    return [`${indent}listen 443 ssl;`, `${indent}listen [::]:443 ssl;`];
  }
  return [`${indent}listen 443 ssl http2;`, `${indent}listen [::]:443 ssl http2;`];
}

export function ensureSingleHttp2OnInServerBlock(block: string, indent = "  "): string {
  const lines = block.split("\n");
  const out: string[] = [];
  let sawHttp2On = false;
  for (const line of lines) {
    if (/^\s*http2\s+on\s*;/.test(nginxActiveLine(line))) {
      if (!sawHttp2On) {
        out.push(`${indent}http2 on;`);
        sawHttp2On = true;
      }
      continue;
    }
    out.push(line);
  }
  if (!sawHttp2On && /listen\s+.*\bssl\b/.test(block)) {
    let insertAt = out.length;
    for (let i = out.length - 1; i >= 0; i--) {
      const active = nginxActiveLine(out[i]!);
      if (LOOPBACK_LISTEN_RE.test(active) || LISTEN_LINE_RE.test(active)) {
        insertAt = i + 1;
        break;
      }
    }
    out.splice(insertAt, 0, `${indent}http2 on;`);
  }
  return out.join("\n");
}

export function replaceLoopbackListensWithPublic443(
  content: string,
  backendPort: number,
  listenSslStyle: NginxListenSslStyle,
): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let firstLoopbackIndent = "  ";
  let removedLoopback = false;
  for (const line of lines) {
    const m = LOOPBACK_LISTEN_RE.exec(nginxActiveLine(line));
    if (!m) {
      out.push(line);
      continue;
    }
    const port = Number(m[3]);
    const extras = m[4] ?? "";
    if (port !== backendPort || !listenLineHasProxyProtocol(extras)) {
      out.push(line);
      continue;
    }
    if (!removedLoopback) {
      firstLoopbackIndent = m[1] ?? "  ";
      const [v4, v6] = renderPublic443ListenPair(firstLoopbackIndent, listenSslStyle);
      out.push(v4, v6);
      removedLoopback = true;
    }
  }
  if (!removedLoopback) {
    return content;
  }
  let body = out.join("\n");
  if (listenSslStyle === "modern_http2_directive") {
    body = ensureSingleHttp2OnInServerBlock(body, firstLoopbackIndent);
  }
  return body;
}

/** Rewrite public :443 http listens to loopback backend (idempotent when already on backendPort). */
export function rewriteNginxHttpsListensToBackend(
  content: string,
  backendPort: number,
  opts?: {
    withProxyProtocol?: boolean;
    realIpDirectives?: boolean;
    listenSslStyle?: NginxListenSslStyle;
  },
): { content: string; changed: boolean; manifest: HttpsListenManifestEntry[] } {
  const withProxyProtocol = opts?.withProxyProtocol ?? true;
  const style = opts?.listenSslStyle;
  const modern =
    style === "modern_http2_directive" ||
    (style === undefined && vhostUsesModernHttp2Directive(content));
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
    if (active.includes(`127.0.0.1:${backendPort}`) || active.includes(`[::1]:${backendPort}`)) {
      out.push(line);
      continue;
    }
    manifest.push({ file: "", original: line.trim() });
    changed = true;
    const migrated =
      loopbackListenLineFromPublic(line, backendPort, withProxyProtocol, {
        modernHttp2Directive: modern,
      }) ??
      `${m[1] ?? ""}listen ${m[2] ? "[::1]" : "127.0.0.1"}:${backendPort} ssl${withProxyProtocol ? " proxy_protocol" : ""};${m[4] ?? ""}`;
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
      const s = nginxActiveLine(line).trim();
      if (drop.has(s)) return false;
      if (s.startsWith("set_real_ip_from ") && s.endsWith(";")) return false;
      return s !== "real_ip_header proxy_protocol;";
    })
    .join("\n");
}

export function restoreNginxHttpsListensFromManifest(
  fileContent: string,
  _entriesForFile: HttpsListenManifestEntry[],
  backendPort: number,
  listenSslStyle: NginxListenSslStyle = "legacy_http2_on_listen",
): string {
  return replaceLoopbackListensWithPublic443(fileContent, backendPort, listenSslStyle);
}

export function hasLoopbackSslListen(content: string, backendPort: number): boolean {
  const re = new RegExp(
    `^\\s*listen\\s+(127\\.0\\.0\\.1|\\[::1\\]):${backendPort}\\s+ssl`,
    "m",
  );
  return content.split("\n").some((line) => re.test(nginxActiveLine(line)));
}