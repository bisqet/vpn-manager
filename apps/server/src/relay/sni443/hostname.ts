const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** LDH hostname, lowercase, no wildcard, not an IP. */
export function normalizeSniHostname(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253) {
    throw new Error(`invalid SNI hostname: ${raw}`);
  }
  if (host.includes("*") || host.includes("_")) {
    throw new Error(`invalid SNI hostname: ${raw}`);
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    throw new Error(`SNI must be a hostname, not an IP: ${raw}`);
  }
  const labels = host.split(".");
  if (labels.some((l) => !l || l.length > 63 || !LABEL_RE.test(l))) {
    throw new Error(`invalid SNI hostname: ${raw}`);
  }
  return host;
}

export function isParentOrChildHostname(a: string, b: string): boolean {
  const left = normalizeSniHostname(a);
  const right = normalizeSniHostname(b);
  if (left === right) return true;
  return left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}