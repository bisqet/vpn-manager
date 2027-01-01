import { normalizeSniHostname } from "./hostname";

/** Parse `nginx -T` stdout for server_name values (http blocks only, best-effort). */
export function collectWebsiteServerNamesFromNginxT(nginxT: string): Set<string> {
  const names = new Set<string>();
  const re = /server_name\s+([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(nginxT))) {
    const chunk = m[1] ?? "";
    for (const token of chunk.split(/\s+/)) {
      const t = token.trim();
      if (!t || t === "_" || t.startsWith("$")) continue;
      try {
        names.add(normalizeSniHostname(t));
      } catch {
        // skip invalid tokens
      }
    }
  }
  return names;
}

export function mergeReservedWebsiteNames(
  ...sets: Array<Iterable<string> | ReadonlySet<string>>
): Set<string> {
  const out = new Set<string>();
  for (const set of sets) {
    for (const n of set) {
      try {
        out.add(normalizeSniHostname(n));
      } catch {
        // ignore
      }
    }
  }
  return out;
}