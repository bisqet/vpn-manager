declare global {
  interface Window {
    __VPN_MANAGER_BASE_PATH__?: string;
  }
}

/** App URL prefix with leading slash and trailing slash (or `/` at root). */
export function getAppBaseHref(): string {
  const raw = window.__VPN_MANAGER_BASE_PATH__;
  if (!raw || raw === "/") return "/";
  return raw.endsWith("/") ? raw : `${raw}/`;
}

/** Router `basename` without trailing slash; `undefined` at site root. */
export function getRouterBasename(): string | undefined {
  const href = getAppBaseHref();
  if (href === "/") return undefined;
  return href.replace(/\/$/, "");
}

export function withAppBase(path: string): string {
  const href = getAppBaseHref();
  if (href === "/") return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${href.replace(/\/$/, "")}${normalized}`;
}