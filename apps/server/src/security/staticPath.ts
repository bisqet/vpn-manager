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