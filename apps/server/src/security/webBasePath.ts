import { randomBytes } from "node:crypto";

const URL_SAFE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Generate a secret path segment (16–24 url-safe chars). */
export function generateWebBasePathSegment(byteLength = 16): string {
  const bytes = randomBytes(byteLength);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += URL_SAFE_ALPHABET[bytes[i]! % URL_SAFE_ALPHABET.length];
  }
  return out.slice(0, 24);
}

/**
 * Normalize user/env input to an internal slug (`""` = site root `/`).
 * Accepts `/`, `//`, empty, or `/segment/` forms.
 */
export function normalizeWebBasePathSlug(input: string | null | undefined): string {
  if (input === null || input === undefined) return "";
  const trimmed = input.trim();
  if (trimmed === "" || trimmed === "/" || trimmed.toLowerCase() === "auto") return "";
  let s = trimmed;
  if (!s.startsWith("/")) s = `/${s}`;
  if (s.endsWith("/") && s.length > 1) s = s.slice(0, -1);
  const segment = s.slice(1);
  if (!/^[a-z0-9_-]+$/i.test(segment)) {
    throw new Error("webBasePath must contain only URL-safe path segments");
  }
  return segment;
}

/** Public path prefix including leading slash; `/` when at root. */
export function webBasePathPrefix(slug: string): string {
  return slug === "" ? "/" : `/${slug}`;
}

/** Cookie Path attribute (always ends with `/`). */
export function webBasePathCookiePath(slug: string): string {
  return slug === "" ? "/" : `/${slug}/`;
}