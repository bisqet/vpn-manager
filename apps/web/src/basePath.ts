declare global {
  interface Window {
    __VPN_MANAGER_BASE_PATH__?: string;
  }
}

function readBaseHrefFromDom(): string | null {
  if (typeof document === "undefined") return null;
  const href = document.querySelector("base[href]")?.getAttribute("href");
  if (!href || href === "/" || href === "./") return null;
  try {
    const resolved = new URL(href, window.location.origin).pathname;
    if (resolved === "/" || resolved === "") return null;
    return resolved.endsWith("/") ? resolved : `${resolved}/`;
  } catch {
    return href.endsWith("/") ? href : `${href}/`;
  }
}

/** App URL prefix with leading slash and trailing slash (or `/` at root). */
export function getAppBaseHref(): string {
  const raw = window.__VPN_MANAGER_BASE_PATH__;
  if (raw && raw !== "/") {
    return raw.endsWith("/") ? raw : `${raw}/`;
  }
  const fromBaseTag = readBaseHrefFromDom();
  if (fromBaseTag) return fromBaseTag;
  return "/";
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