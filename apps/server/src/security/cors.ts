import { cors } from "hono/cors";

export function parseCorsOriginsFromEnv(): string[] | undefined {
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildCorsMiddleware(isProduction: boolean) {
  const fromEnv = parseCorsOriginsFromEnv();
  if (isProduction) {
    if (fromEnv && fromEnv.length > 0) {
      return cors({ origin: fromEnv, credentials: true });
    }
    return cors({ origin: [], credentials: true });
  }
  const devOrigins = ["http://localhost:5173", "http://127.0.0.1:5173"];
  const origins = fromEnv ? [...new Set([...devOrigins, ...fromEnv])] : devOrigins;
  return cors({ origin: origins, credentials: true });
}