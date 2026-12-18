import type { MiddlewareHandler } from "hono";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export type CsrfOptions = {
  isProduction: boolean;
  extraAllowedOrigins?: string[];
};

function originAllowed(origin: string, host: string, opts: CsrfOptions): boolean {
  try {
    const u = new URL(origin);
    if (`${u.host}` === host) return true;
    if (!opts.isProduction) {
      if (u.hostname === "localhost" || u.hostname === "127.0.0.1") {
        if (u.port === "5173" || u.port === "3000" || u.port === "") return true;
      }
    }
    for (const extra of opts.extraAllowedOrigins ?? []) {
      if (origin === extra) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function csrfProtectionMiddleware(opts: CsrfOptions): MiddlewareHandler {
  return async (c, next) => {
    if (!MUTATING.has(c.req.method)) {
      await next();
      return;
    }
    const host = c.req.header("host") ?? "";
    const origin = c.req.header("origin");
    if (origin) {
      if (!originAllowed(origin, host, opts)) {
        return c.json({ error: "Forbidden" }, 403);
      }
      await next();
      return;
    }
    const referer = c.req.header("referer");
    if (referer) {
      try {
        const r = new URL(referer);
        if (!originAllowed(r.origin, host, opts)) {
          return c.json({ error: "Forbidden" }, 403);
        }
      } catch {
        return c.json({ error: "Forbidden" }, 403);
      }
    } else if (opts.isProduction) {
      return c.json({ error: "Forbidden" }, 403);
    }
    await next();
  };
}