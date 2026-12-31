import type { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  getVpnUserWithTokenBySubscriptionToken,
  listEnabledSubscriptionTokenStrings,
} from "../db/vpnUserTokens";
import { userLimitBlockReason } from "../users/userLimitEnforcement";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import {
  SUBSCRIPTION_CACHE_VARIANT_MATRIX,
  bodyFilenameForUnifiedFormat,
  type SubscriptionCacheVariantSpec,
} from "./subscriptionCacheVariants";
import { buildLiveSubscriptionResponseHeaders } from "./subscriptionCacheHeaders";
import { subscriptionCacheTokenDirKey } from "./subscriptionCacheTokenKey";

export const DEFAULT_SUBSCRIPTION_CACHE_ROOT = "/var/lib/vpn-manager/subcache";
export const DEFAULT_SUBSCRIPTION_CACHE_PORT = 3010;
const SUBCACHE_SEQ_FILE = "release-seq";

export type SubscriptionCacheInvalidateOptions = {
  root?: string;
  allowStandby?: boolean;
  revokeTokens?: string[];
};

export function subscriptionCacheRootFromEnv(): string {
  return process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR?.trim() || DEFAULT_SUBSCRIPTION_CACHE_ROOT;
}

export function subscriptionCacheFallbackConfigured(): boolean {
  const flag = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_FALLBACK?.trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  return existsSync("/usr/local/lib/vpn-manager/subcache-server.py");
}

export function subscriptionCacheListenPortFromEnv(): number {
  const raw = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_PORT?.trim();
  if (!raw) return DEFAULT_SUBSCRIPTION_CACHE_PORT;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n < 65536 ? Math.floor(n) : DEFAULT_SUBSCRIPTION_CACHE_PORT;
}

export function subscriptionCacheReleasesDir(root = subscriptionCacheRootFromEnv()): string {
  return join(root, "releases");
}

export function subscriptionCacheCurrentLink(root = subscriptionCacheRootFromEnv()): string {
  return join(root, "current");
}

export function subscriptionCacheStateDir(root = subscriptionCacheRootFromEnv()): string {
  return join(root, "state");
}

export type SubscriptionCacheServeMeta = {
  enabled: boolean;
  expire_at: number;
  limit_blocked: boolean;
};

export type SubscriptionCacheTokenArtifacts = {
  tokenDirKey: string;
  meta: SubscriptionCacheServeMeta;
  variants: Record<
    string,
    {
      body: string;
      headers: Record<string, string>;
      bodyFilename: string;
    }
  >;
};

function secureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function secureFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function nextMonotonicReleaseId(root: string): string {
  const state = subscriptionCacheStateDir(root);
  secureDir(state);
  const seqPath = join(state, SUBCACHE_SEQ_FILE);
  let seq = 0;
  try {
    seq = Number.parseInt(readFileSync(seqPath, "utf8").trim(), 10) || 0;
  } catch {
    /* first release */
  }
  seq += 1;
  secureFile(seqPath, `${seq}\n`);
  return `${Date.now()}-${seq}`;
}

function resolveProtectedReleasePaths(root: string): Set<string> {
  const protectedPaths = new Set<string>();
  const current = subscriptionCacheCurrentLink(root);
  const previousFile = join(subscriptionCacheStateDir(root), "previous-release");
  if (existsSync(current)) {
    try {
      protectedPaths.add(readlinkSync(current));
    } catch {
      /* ignore */
    }
  }
  if (existsSync(previousFile)) {
    try {
      const prev = readFileSync(previousFile, "utf8").trim();
      if (prev) protectedPaths.add(prev);
    } catch {
      /* ignore */
    }
  }
  return protectedPaths;
}

export async function buildSubscriptionCacheTokenArtifacts(
  db: Database,
  masterKey: Uint8Array,
  token: string,
): Promise<SubscriptionCacheTokenArtifacts | null> {
  const user = getVpnUserWithTokenBySubscriptionToken(db, token);
  if (!user || user.enabled !== 1) return null;
  const limitReason = userLimitBlockReason(user);
  const meta: SubscriptionCacheServeMeta = {
    enabled: user.enabled === 1,
    expire_at: user.expire_at ?? 0,
    limit_blocked: limitReason !== null,
  };
  if (meta.limit_blocked) return null;

  const variants: SubscriptionCacheTokenArtifacts["variants"] = {};

  for (const spec of SUBSCRIPTION_CACHE_VARIANT_MATRIX) {
    await addVariantArtifacts({
      db,
      masterKey,
      token,
      spec,
      variants,
    });
  }

  if (Object.keys(variants).length === 0) return null;
  return { tokenDirKey: subscriptionCacheTokenDirKey(token), meta, variants };
}

async function addVariantArtifacts(input: {
  db: Database;
  masterKey: Uint8Array;
  token: string;
  spec: SubscriptionCacheVariantSpec;
  variants: SubscriptionCacheTokenArtifacts["variants"];
}): Promise<void> {
  const rendered = await renderUnifiedUserSubscription({
    db: input.db,
    masterKey: input.masterKey,
    token: input.token,
    userAgent: input.spec.userAgent,
    formatParam: input.spec.formatParam ?? null,
  });
  if (!rendered) return;

  const headers = buildLiveSubscriptionResponseHeaders(rendered);
  const bodyFilename = bodyFilenameForUnifiedFormat(
    rendered.format === "raw" ? "raw" : rendered.format,
  );
  input.variants[input.spec.variantKey] = {
    body: rendered.body,
    headers,
    bodyFilename,
  };
}

export async function buildFullSubscriptionCacheArtifacts(
  db: Database,
  masterKey: Uint8Array,
): Promise<SubscriptionCacheTokenArtifacts[]> {
  const tokens = listEnabledSubscriptionTokenStrings(db);
  const out: SubscriptionCacheTokenArtifacts[] = [];
  for (const subToken of tokens) {
    const artifacts = await buildSubscriptionCacheTokenArtifacts(db, masterKey, subToken);
    if (artifacts) out.push(artifacts);
  }
  return out;
}

export function writeSubscriptionCacheRelease(
  releaseDir: string,
  artifacts: SubscriptionCacheTokenArtifacts[],
): void {
  rmSync(releaseDir, { recursive: true, force: true });
  secureDir(releaseDir);

  for (const entry of artifacts) {
    const tokenDir = join(releaseDir, entry.tokenDirKey);
    secureDir(tokenDir);
    secureFile(join(tokenDir, "meta.json"), JSON.stringify(entry.meta));
    const index: Record<string, { bodyFile: string; headersFile: string }> = {};
    for (const [variantKey, variant] of Object.entries(entry.variants)) {
      const variantDir = join(tokenDir, "variants", variantKey);
      secureDir(variantDir);
      const bodyPath = join(variantDir, variant.bodyFilename);
      secureFile(bodyPath, variant.body);
      const headersPath = join(variantDir, "headers.json");
      secureFile(headersPath, JSON.stringify(variant.headers));
      index[variantKey] = {
        bodyFile: join("variants", variantKey, variant.bodyFilename),
        headersFile: join("variants", variantKey, "headers.json"),
      };
    }
    secureFile(join(tokenDir, "index.json"), JSON.stringify({ variants: index }));
  }
}

export function publishSubscriptionCacheRelease(releaseDir: string, root = subscriptionCacheRootFromEnv()): string {
  const releases = subscriptionCacheReleasesDir(root);
  secureDir(releases);
  const releaseId = nextMonotonicReleaseId(root);
  const dest = join(releases, releaseId);
  renameSync(releaseDir, dest);

  const state = subscriptionCacheStateDir(root);
  secureDir(state);
  const current = subscriptionCacheCurrentLink(root);
  try {
    if (existsSync(current)) {
      const prev = readlinkSync(current);
      secureFile(join(state, "previous-release"), `${prev}\n`);
    }
  } catch {
    /* no previous */
  }

  secureDir(root);
  const tmpLink = join(root, `.current.${process.pid}`);
  symlinkSync(dest, tmpLink);
  renameSync(tmpLink, current);
  pruneOldCacheReleases(root);
  return dest;
}

export function pruneOldCacheReleases(root = subscriptionCacheRootFromEnv(), keep = 3): void {
  const releases = subscriptionCacheReleasesDir(root);
  const protectedPaths = resolveProtectedReleasePaths(root);
  let entries: { name: string; path: string }[] = [];
  try {
    entries = readdirSync(releases, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, path: join(releases, d.name) }));
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const droppable = entries.filter((e) => !protectedPaths.has(e.path));
  while (droppable.length > keep) {
    const drop = droppable.shift();
    if (drop) rmSync(drop.path, { recursive: true, force: true });
  }
}

/** Remove revoked/rotated tokens from the active cache release immediately (synchronous). */
export function removeSubscriptionCacheTokens(tokens: string[], root = subscriptionCacheRootFromEnv()): void {
  if (tokens.length === 0) return;
  const current = subscriptionCacheCurrentLink(root);
  let releasePath: string;
  try {
    releasePath = readlinkSync(current);
  } catch {
    return;
  }
  for (const token of tokens) {
    const dir = join(releasePath, subscriptionCacheTokenDirKey(token));
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function refreshSubscriptionCacheAll(
  db: Database,
  masterKey: Uint8Array,
  opts?: { root?: string; throwOnError?: boolean },
): Promise<{ tokenCount: number; releaseId: string }> {
  const root = opts?.root ?? subscriptionCacheRootFromEnv();
  try {
    const artifacts = await buildFullSubscriptionCacheArtifacts(db, masterKey);
    const staging = join(root, ".staging");
    writeSubscriptionCacheRelease(staging, artifacts);
    const published = publishSubscriptionCacheRelease(staging, root);
    return { tokenCount: artifacts.length, releaseId: published.split("/").pop() ?? "" };
  } catch (err) {
    if (opts?.throwOnError) throw err;
    throw err;
  }
}