export type MgmtTunnelCdnEndpointHint = {
  deliveryDomain: string;
  originServerLabel: string;
  originIsPanel: boolean | null;
};

export function resolveCdnPathForDisplay(formPath: string, panelDefaultPath: string): string {
  const trimmed = formPath.trim() || panelDefaultPath.trim();
  if (!trimmed) return panelDefaultPath;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function cdnPathDiffersFromPrefill(formPath: string, panelDefaultPath: string): boolean {
  return (
    resolveCdnPathForDisplay(formPath, panelDefaultPath) !==
    resolveCdnPathForDisplay("", panelDefaultPath)
  );
}

/** Returns a user-visible error when the path is not safe for nginx, or null when valid. */
export function validateMgmtCdnWebSocketPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (path === "/" || /^\/+$/.test(path)) {
    return "WebSocket path must not be / (use a path under the site root).";
  }
  if (path.length > 1 && path.endsWith("/")) {
    return "Path must not end with a trailing slash.";
  }
  if (path.includes("//")) {
    return "Path must not contain empty segments (//).";
  }
  if (path.split("/").some((seg) => seg === ".." || seg === ".")) {
    return "Path must not contain . or .. segments.";
  }
  if (!/^\/[a-zA-Z0-9._~/-]*$/.test(path)) {
    return "Path may only contain URL-safe characters.";
  }
  return null;
}

export function liveCdnOriginWarning(
  cdnDomain: string,
  endpoints: MgmtTunnelCdnEndpointHint[],
): string | null {
  const trimmed = cdnDomain.trim();
  if (!trimmed) return null;
  const match = endpoints.find((e) => e.deliveryDomain.toLowerCase() === trimmed.toLowerCase());
  if (!match || match.originIsPanel !== false) {
    return null;
  }
  return `CDN endpoint for ${match.deliveryDomain} uses origin server “${match.originServerLabel}”. For a CDN WebSocket management tunnel, the CDN origin must be this panel server.`;
}

export function buildDisplayedCdnOriginWarning(args: {
  typedDomain: string;
  savedDomain: string | null | undefined;
  serverWarning: string | null;
  endpoints: MgmtTunnelCdnEndpointHint[];
}): string | null {
  const live = liveCdnOriginWarning(args.typedDomain, args.endpoints);
  const saved = (args.savedDomain ?? "").trim();
  const typed = args.typedDomain.trim();
  if (typed && saved && typed.toLowerCase() === saved.toLowerCase()) {
    return args.serverWarning ?? live;
  }
  return live;
}