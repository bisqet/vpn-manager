import type { Database } from "bun:sqlite";
import { getAppSettings } from "../db/appSettings";
import { parseCorsOriginsFromEnv } from "./cors";
import { parseIpAllowlistCsv } from "./ipAllowlist";
import { parseTrustProxy } from "./clientIp";
import {
  normalizeWebBasePathSlug,
  webBasePathCookiePath,
  webBasePathPrefix,
} from "./webBasePath";

export type ResolvedSecurityConfig = {
  webBasePathSlug: string;
  webBasePathPrefix: string;
  cookiePath: string;
  trustProxy: boolean;
  isProduction: boolean;
  corsOrigins: string[] | undefined;
  ipAllowlist: string[];
};

function readWebBasePathEnv(): string | undefined {
  const raw = process.env.WEB_BASE_PATH?.trim();
  if (raw === undefined || raw === "") return undefined;
  return raw;
}

export function resolveWebBasePathSlug(db: Database): string {
  const envRaw = readWebBasePathEnv();
  const settings = getAppSettings(db);
  if (envRaw !== undefined) {
    if (envRaw.toLowerCase() === "auto") {
      return normalizeWebBasePathSlug(settings.webBasePath);
    }
    return normalizeWebBasePathSlug(envRaw);
  }
  if (settings.webBasePath) {
    return normalizeWebBasePathSlug(settings.webBasePath);
  }
  return "";
}

export function resolveSecurityConfig(db: Database): ResolvedSecurityConfig {
  const slug = resolveWebBasePathSlug(db);
  const settings = getAppSettings(db);
  const envAllowlist = parseIpAllowlistCsv(process.env.IP_ALLOWLIST);
  const dbAllowlist = parseIpAllowlistCsv(settings.ipAllowlist);
  const ipAllowlist = envAllowlist.length > 0 ? envAllowlist : dbAllowlist;
  const isProduction = process.env.NODE_ENV === "production";
  return {
    webBasePathSlug: slug,
    webBasePathPrefix: webBasePathPrefix(slug),
    cookiePath: webBasePathCookiePath(slug),
    trustProxy: parseTrustProxy(),
    isProduction,
    corsOrigins: parseCorsOriginsFromEnv(),
    ipAllowlist,
  };
}

/** Default test/dev config: root path, no allowlist, trust proxy off. */
export const DEFAULT_TEST_SECURITY: ResolvedSecurityConfig = {
  webBasePathSlug: "",
  webBasePathPrefix: "/",
  cookiePath: "/",
  trustProxy: false,
  isProduction: false,
  corsOrigins: undefined,
  ipAllowlist: [],
};