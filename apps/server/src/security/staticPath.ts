import { resolve, sep } from "node:path";

/** Resolve a file under staticDir; returns null if the path escapes staticDir. */
export function safeStaticFilePath(staticDir: string, requestPath: string): string | null {
  const normalized = requestPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.includes("\0")) return null;
  const filePath = resolve(staticDir, normalized);
  const root = resolve(staticDir);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (filePath !== root && !filePath.startsWith(prefix)) {
    return null;
  }
  return filePath;
}

export function requestPathToRelative(cleanPath: string): string {
  if (cleanPath === "/" || cleanPath === "") return "index.html";
  return cleanPath.startsWith("/") ? cleanPath.slice(1) : cleanPath;
}

/**
 * When the site Hono app is mounted at `/${slug}`, `c.req.path` is still the full URL path
 * (e.g. `/slug/assets/app.js`). Map that to the path the static file resolver expects.
 */
export function stripMountedWebBasePath(fullPath: string, webBasePathSlug: string): string {
  if (webBasePathSlug === "") return fullPath;
  const prefix = `/${webBasePathSlug}`;
  if (fullPath === prefix) return "/";
  if (fullPath.startsWith(`${prefix}/`)) {
    const rest = fullPath.slice(prefix.length);
    return rest === "" ? "/" : rest;
  }
  return fullPath;
}