const FRAG_RE = /#([^#]*)$/;

/** Clone a VLESS share link to public port 443 with ` 443` suffix on the profile name. */
export function cloneVlessLinkToPort443(link: string, sni443: string): string {
  const m = /^vless:\/\/([^@]+)@([^:]+):(\d+)\?([^#]*)(#.*)?$/i.exec(link);
  if (!m) return link;
  const [, user, host, , queryRaw] = m;
  const params = new URLSearchParams(queryRaw);
  params.set("sni", sni443);
  const query = params.toString();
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
      const sni = new URLSearchParams(line.split("?")[1]?.split("#")[0] ?? "").get("sni");
      if (sni) out.push(cloneVlessLinkToPort443(line, sni));
    }
    out.push(line);
  }
  return out;
}

function setXrayOutboundRealitySni(ob: Record<string, unknown>, sni: string): void {
  const stream = ob.streamSettings as Record<string, unknown> | undefined;
  const rs = stream?.realitySettings as Record<string, unknown> | undefined;
  if (rs) rs.serverName = sni;
  const xhttp = stream?.xhttpSettings as Record<string, unknown> | undefined;
  if (xhttp && typeof xhttp.host === "string") xhttp.host = sni;
}

function setSingboxOutboundRealitySni(ob: Record<string, unknown>, sni: string): void {
  const tls = ob.tls as Record<string, unknown> | undefined;
  if (tls) tls.server_name = sni;
}

export function duplicateXrayOutboundFor443(
  ob: Record<string, unknown>,
  sni443: string,
): Record<string, unknown> {
  const clone = structuredClone(ob) as Record<string, unknown>;
  const tag = String(clone.tag ?? "");
  clone.tag = `${tag}-443`;
  const settings = clone.settings as { vnext?: { port?: number }[] } | undefined;
  const vnext = settings?.vnext?.[0];
  if (vnext) vnext.port = 443;
  setXrayOutboundRealitySni(clone, sni443);
  return clone;
}

export function duplicateSingboxOutboundFor443(
  ob: Record<string, unknown>,
  sni443: string,
): Record<string, unknown> {
  const clone = structuredClone(ob) as Record<string, unknown>;
  const tag = String(clone.tag ?? "");
  clone.tag = `${tag}-443`;
  if (typeof clone.server_port === "number") clone.server_port = 443;
  setSingboxOutboundRealitySni(clone, sni443);
  return clone;
}