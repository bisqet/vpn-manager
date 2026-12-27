export type MgmtTunnelCdnEndpointHint = {
  deliveryDomain: string;
  originServerLabel: string;
  originIsPanel: boolean;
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

export function liveCdnOriginWarning(
  cdnDomain: string,
  endpoints: MgmtTunnelCdnEndpointHint[],
): string | null {
  const trimmed = cdnDomain.trim();
  if (!trimmed) return null;
  const match = endpoints.find((e) => e.deliveryDomain.toLowerCase() === trimmed.toLowerCase());
  if (!match || match.originIsPanel) return null;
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