/**
 * Nginx config line helpers: strip end-of-line `#` comments and match active `listen` on port 443
 * without substring false positives (4430, 44330).
 */

export function nginxActiveLine(line: string): string {
  const hash = line.indexOf("#");
  const without = hash >= 0 ? line.slice(0, hash) : line;
  return without.replace(/\s+$/, "");
}

/** Active line only: `listen` on TCP 443 with `ssl`, not 4430/44330. */
export const LISTEN_443_SSL_RE =
  /^(\s*)listen\s+(\[::\]:)?443(?!\d)\s+ssl([^;]*);(.*)$/;

export function matchListen443SslLine(activeLine: string): RegExpExecArray | null {
  return LISTEN_443_SSL_RE.exec(activeLine);
}

/** `listen` on TCP 443 (stream/http), not 4430/44330. */
export const LISTEN_443_RE = /^(\s*)listen\s+(\[::\]:)?443(?!\d)(\s|;|$)/;

export function matchListen443Line(activeLine: string): boolean {
  return LISTEN_443_RE.test(activeLine);
}