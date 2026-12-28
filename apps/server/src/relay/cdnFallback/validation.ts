import { validateMgmtCdnPathStructure } from "../../vpn/mgmtTunnelCdnPath";

const DELIVERY_DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;

export function normalizeDeliveryDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  if (host.includes("://")) return null;
  if (host.includes("/") || host.includes(":")) return null;
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!DELIVERY_DOMAIN_RE.test(host)) return null;
  return host;
}

export function validateDeliveryDomainForWrite(
  raw: string | null | undefined,
): { ok: true; domain: string } | { ok: false; error: string } {
  const domain = normalizeDeliveryDomain(raw ?? "");
  if (!domain) {
    return { ok: false, error: "Delivery domain must be a hostname (lowercase, no scheme, path, or port)" };
  }
  return { ok: true, domain };
}

export function normalizeCdnXhttpPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim() || "/assets/v2/feed";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function validateCdnXhttpPathForWrite(
  raw: string | null | undefined,
): { ok: true; path: string } | { ok: false; error: string } {
  const path = normalizeCdnXhttpPath(raw);
  if (path === "/" || /^\/+$/.test(path)) {
    return { ok: false, error: "XHTTP path must not be /" };
  }
  if (path.endsWith("/")) {
    return { ok: false, error: "XHTTP path must not end with /" };
  }
  const segments = path.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, error: "XHTTP path must not contain . or .. segments" };
  }
  const structureError = validateMgmtCdnPathStructure(path);
  if (structureError) {
    return { ok: false, error: structureError };
  }
  return { ok: true, path };
}

export class CdnValidationError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "CdnValidationError";
  }
}

export function pathsConflict(a: string, b: string): boolean {
  const pa = normalizeCdnXhttpPath(a);
  const pb = normalizeCdnXhttpPath(b);
  if (pa === pb) return true;
  return pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}