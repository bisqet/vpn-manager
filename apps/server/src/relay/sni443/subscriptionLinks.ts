const FRAG_RE = /#([^#]*)$/;

/** Clone a VLESS share link to public port 443 with ` 443` suffix on the profile name. */
export function cloneVlessLinkToPort443(link: string, opts?: { sni?: string }): string {
  const m = /^vless:\/\/([^@]+)@([^:]+):(\d+)\?([^#]*)(#.*)?$/i.exec(link);
  if (!m) return link;
  const [, user, host, , queryRaw] = m;
  let query = queryRaw;
  if (opts?.sni) {
    const params = new URLSearchParams(query);
    params.set("sni", opts.sni);
    query = params.toString();
  }
  const fragMatch = FRAG_RE.exec(link);
  const nameRaw = fragMatch?.[1] ?? "";
  const decoded = decodeURIComponent(nameRaw);
  const name443 = decoded.endsWith(" 443") ? decoded : `${decoded} 443`;
  const newFrag = `#${encodeURIComponent(name443)}`;
  return `vless://${user}@${host}:443?${query}${newFrag}`;
}

export function interleavePort443VlessLinks(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith("vless://")) {
      out.push(cloneVlessLinkToPort443(line));
    }
    out.push(line);
  }
  return out;
}

export function duplicateXrayOutboundFor443(ob: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(ob) as Record<string, unknown>;
  const tag = String(clone.tag ?? "");
  clone.tag = `${tag}-443`;
  const settings = clone.settings as { vnext?: { port?: number }[] } | undefined;
  const vnext = settings?.vnext?.[0];
  if (vnext) vnext.port = 443;
  const stream = clone.streamSettings as Record<string, unknown> | undefined;
  if (stream?.xhttpSettings && typeof stream.xhttpSettings === "object") {
    // preserve
  }
  return clone;
}

export function duplicateSingboxOutboundFor443(ob: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(ob) as Record<string, unknown>;
  const tag = String(clone.tag ?? "");
  clone.tag = `${tag}-443`;
  if (typeof clone.server_port === "number") clone.server_port = 443;
  return clone;
}