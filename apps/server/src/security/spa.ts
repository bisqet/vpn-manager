import {
  requestPathToRelative,
  safeStaticFilePath,
  stripMountedWebBasePath,
} from "./staticPath";

export { requestPathToRelative, safeStaticFilePath, stripMountedWebBasePath };

const SPA_ROUTE_ROOTS = new Set([
  "login",
  "vpns",
  "relays",
  "chains",
  "users",
  "profiles",
  "routing",
  "import",
  "export",
  "settings",
]);

/** Whether a non-file URL should return the SPA shell (not a plain 404). */
export function isSpaFallbackPath(requestPath: string): boolean {
  if (requestPath === "index.html") return true;
  if (requestPath.startsWith("assets/")) return false;
  const segments = requestPath.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const root = segments[0] ?? "";
  return SPA_ROUTE_ROOTS.has(root);
}

/** Whether an SPA page route may be served without an authenticated session. */
export function isPublicSpaPath(requestPath: string): boolean {
  const segments = requestPath.split("/").filter(Boolean);
  return segments[0] === "login";
}

export function injectSpaBasePath(html: string, webBasePathSlug: string): string {
  const baseHref = webBasePathSlug === "" ? "/" : `/${webBasePathSlug}/`;
  const windowBase = webBasePathSlug === "" ? "/" : `/${webBasePathSlug}`;
  const baseTag = `<base href="${baseHref}">`;
  const script = `<script>window.__VPN_MANAGER_BASE_PATH__=${JSON.stringify(windowBase)};</script>`;
  const injection = `${baseTag}\n    ${script}`;
  const headOpen = /<head(\s[^>]*)?>/i;
  if (headOpen.test(html)) {
    return html.replace(headOpen, (match) => `${match}\n    ${injection}`);
  }
  return `${injection}\n${html}`;
}
