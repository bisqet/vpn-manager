import type { Database } from "bun:sqlite";
import { getPanelControlPlane, type PanelControlPlaneRow } from "./controlPlaneDb";
import { normalizeWebBasePathSlug, webBasePathPrefix } from "../security/webBasePath";
import { panelIdentityPathFromDeps, readPanelIdentityFile, PANEL_IDENTITY_PATH } from "./panelIdentity";
import { getAppSettings } from "../db/appSettings";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function buildRecommendedPanelUrl(opts: {
  panelHost: string;
  panelPort: number;
  webBasePathSlug: string;
}): string {
  const prefix = webBasePathPrefix(opts.webBasePathSlug);
  const portSegment = opts.panelPort === 443 ? "" : `:${opts.panelPort}`;
  const path =
    prefix === "/"
      ? "/"
      : `${prefix.endsWith("/") ? prefix : `${prefix}/`}`;
  return `https://${opts.panelHost}${portSegment}${path === "/" ? "/" : path}`;
}

export function isLoopbackPanelUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return true;
  }
}

/** Resolve public panel URL from an incoming HTTP request (never loopback). */
export function publicPanelUrlFromRequest(headers: Headers, webBasePathSlug: string): string | null {
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || headers.get("host")?.trim();
  if (!host) return null;
  const hostname = host.replace(/:\d+$/, "");
  if (LOOPBACK_HOSTS.has(hostname)) return null;
  const protoHdr = headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = protoHdr === "http" ? "http" : "https";
  const portMatch = host.match(/:(\d+)$/);
  const explicitPort = portMatch ? Number(portMatch[1]) : proto === "https" ? 443 : 80;
  return buildRecommendedPanelUrl({
    panelHost: hostname,
    panelPort: explicitPort,
    webBasePathSlug,
  });
}

export function getPersistedPrimaryPublicPanelUrl(db: Database): string | null {
  const row = getPanelControlPlane(db);
  const raw = row.primary_public_panel_url?.trim();
  if (!raw || isLoopbackPanelUrl(raw)) return null;
  return raw;
}

export function setPrimaryPublicPanelUrl(db: Database, url: string): PanelControlPlaneRow {
  if (isLoopbackPanelUrl(url)) {
    throw new Error("Refusing to persist loopback panel URL");
  }
  getPanelControlPlane(db);
  db.query(
    `UPDATE panel_control_plane SET primary_public_panel_url = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(url);
  return getPanelControlPlane(db);
}

/** Public URL for standby source / sync — persisted origin, env panel host, never subscription domain. */
export async function buildLocalPrimaryPanelUrl(
  db: Database,
  opts?: { localAppPort?: number; requestHeaders?: Headers; panelIdentityPath?: string; sourceConfigDir?: string },
): Promise<string> {
  const settings = getAppSettings(db);
  const slug = normalizeWebBasePathSlug(settings.webBasePath);
  const identityPath = opts?.panelIdentityPath ?? panelIdentityPathFromDeps(opts ?? {});
  const identity = await readPanelIdentityFile(identityPath).catch(() => null);
  if (identity?.panelUrl && !isLoopbackPanelUrl(identity.panelUrl)) {
    return identity.panelUrl;
  }
  const persisted = getPersistedPrimaryPublicPanelUrl(db);
  if (persisted) return persisted;
  if (opts?.requestHeaders) {
    const fromReq = publicPanelUrlFromRequest(opts.requestHeaders, slug);
    if (fromReq) return fromReq;
  }
  const appPort = opts?.localAppPort ?? 3000;
  const loopback = `http://127.0.0.1:${appPort}${slug ? `/${slug}/` : "/"}`;
  return loopback;
}

/** Standby sync / mirror must not use loopback as standby source URL. */
export async function requirePublicPrimaryPanelUrl(
  db: Database,
  opts?: { localAppPort?: number; requestHeaders?: Headers; panelIdentityPath?: string; sourceConfigDir?: string },
): Promise<string> {
  const url = await buildLocalPrimaryPanelUrl(db, opts);
  if (isLoopbackPanelUrl(url)) {
    throw new Error(
      "No public panel URL is configured. Open the panel via its public HTTPS URL (or set a persisted primary URL) before configuring standby.",
    );
  }
  return url;
}