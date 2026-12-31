import type { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getVpnUserWithTokenBySubscriptionToken,
  listEnabledSubscriptionTokenStrings,
} from "../db/vpnUserTokens";
import { userLimitBlockReason } from "../users/userLimitEnforcement";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import {
  SUBSCRIPTION_CACHE_UA_VARIANTS,
  bodyFilenameForUnifiedFormat,
  subscriptionCacheVariantDirectory,
  type SubscriptionCacheVariantSpec,
} from "./subscriptionCacheVariants";
import {
  buildLiveSubscriptionResponseHeaders,
  cacheVariantHeaderSuffixForRendered,
} from "./subscriptionCacheHeaders";

export const DEFAULT_SUBSCRIPTION_CACHE_ROOT = "/var/lib/vpn-manager/subcache";
export const DEFAULT_SUBSCRIPTION_CACHE_PORT = 3010;

export function subscriptionCacheRootFromEnv(): string {
  return process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR?.trim() || DEFAULT_SUBSCRIPTION_CACHE_ROOT;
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

export type SubscriptionCacheTokenArtifacts = {
  token: string;
  variants: Record<
    string,
    {
      body: string;
      headers: Record<string, string>;
      bodyFilename: string;
    }
  >;
};

export async function buildSubscriptionCacheTokenArtifacts(
  db: Database,
  masterKey: Uint8Array,
  token: string,
): Promise<SubscriptionCacheTokenArtifacts | null> {
  const user = getVpnUserWithTokenBySubscriptionToken(db, token);
  if (!user || user.enabled !== 1) return null;
  if (userLimitBlockReason(user) !== null) return null;

  const variants: SubscriptionCacheTokenArtifacts["variants"] = {};
  const seenDirs = new Set<string>();

  for (const spec of SUBSCRIPTION_CACHE_UA_VARIANTS) {
    await addVariantArtifacts({
      db,
      masterKey,
      token,
      spec,
      variants,
      seenDirs,
    });
  }

  if (Object.keys(variants).length === 0) return null;
  return { token, variants };
}

async function addVariantArtifacts(input: {
  db: Database;
  masterKey: Uint8Array;
  token: string;
  spec: SubscriptionCacheVariantSpec;
  variants: SubscriptionCacheTokenArtifacts["variants"];
  seenDirs: Set<string>;
}): Promise<void> {
  const rendered = await renderUnifiedUserSubscription({
    db: input.db,
    masterKey: input.masterKey,
    token: input.token,
    userAgent: input.spec.userAgent ?? null,
    formatParam: input.spec.formatParam ?? null,
  });
  if (!rendered) return;

  const headerSuffix = cacheVariantHeaderSuffixForRendered(rendered);
  const dirKey = subscriptionCacheVariantDirectory(input.spec.key, headerSuffix);
  if (input.seenDirs.has(dirKey)) return;
  input.seenDirs.add(dirKey);

  const headers = buildLiveSubscriptionResponseHeaders(rendered);
  const bodyFilename = bodyFilenameForUnifiedFormat(rendered.format === "raw" ? "raw" : rendered.format);
  input.variants[dirKey] = {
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
  mkdirSync(releaseDir, { recursive: true });

  for (const entry of artifacts) {
    const tokenDir = join(releaseDir, entry.token);
    mkdirSync(tokenDir, { recursive: true });
    const index: Record<string, { bodyFile: string; headersFile: string }> = {};
    for (const [variantKey, variant] of Object.entries(entry.variants)) {
      const variantDir = join(tokenDir, "variants", variantKey);
      mkdirSync(variantDir, { recursive: true });
      const bodyPath = join(variantDir, variant.bodyFilename);
      writeFileSync(bodyPath, variant.body, "utf8");
      const headersPath = join(variantDir, "headers.json");
      writeFileSync(headersPath, JSON.stringify(variant.headers, null, 0), "utf8");
      index[variantKey] = {
        bodyFile: join("variants", variantKey, variant.bodyFilename),
        headersFile: join("variants", variantKey, "headers.json"),
      };
    }
    writeFileSync(join(tokenDir, "index.json"), JSON.stringify({ variants: index }, null, 0), "utf8");
  }
}

export function publishSubscriptionCacheRelease(releaseDir: string, root = subscriptionCacheRootFromEnv()): string {
  const releases = subscriptionCacheReleasesDir(root);
  mkdirSync(releases, { recursive: true });
  const id = releaseDir.split("/").pop() || String(Date.now());
  const dest = join(releases, id);
  if (dest !== releaseDir) {
    renameSync(releaseDir, dest);
  }
  const current = subscriptionCacheCurrentLink(root);
  mkdirSync(root, { recursive: true });
  const tmpLink = join(root, `.current.${process.pid}`);
  symlinkSync(dest, tmpLink);
  renameSync(tmpLink, current);
  pruneOldCacheReleases(root);
  return dest;
}

export function pruneOldCacheReleases(root = subscriptionCacheRootFromEnv(), keep = 3): void {
  const releases = subscriptionCacheReleasesDir(root);
  let entries: { name: string; path: string }[] = [];
  try {
    entries = readdirSync(releases, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, path: join(releases, d.name) }));
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  while (entries.length > keep) {
    const drop = entries.shift();
    if (drop) rmSync(drop.path, { recursive: true, force: true });
  }
}

export async function refreshSubscriptionCacheAll(
  db: Database,
  masterKey: Uint8Array,
  opts?: { root?: string },
): Promise<{ tokenCount: number; releaseId: string }> {
  const root = opts?.root ?? subscriptionCacheRootFromEnv();
  const artifacts = await buildFullSubscriptionCacheArtifacts(db, masterKey);
  const staging = join(root, `staging-${crypto.randomUUID()}`);
  writeSubscriptionCacheRelease(staging, artifacts);
  const published = publishSubscriptionCacheRelease(staging, root);
  return { tokenCount: artifacts.length, releaseId: published.split("/").pop() ?? "" };
}

export async function refreshSubscriptionCacheForToken(
  db: Database,
  masterKey: Uint8Array,
  token: string,
  opts?: { root?: string },
): Promise<void> {
  const root = opts?.root ?? subscriptionCacheRootFromEnv();
  const current = subscriptionCacheCurrentLink(root);
  const artifacts = await buildFullSubscriptionCacheArtifacts(db, masterKey);
  const filtered = artifacts.filter((a) => a.token !== token);
  const one = await buildSubscriptionCacheTokenArtifacts(db, masterKey, token);
  if (one) filtered.push(one);

  const staging = join(root, `staging-${crypto.randomUUID()}`);
  writeSubscriptionCacheRelease(staging, filtered);
  publishSubscriptionCacheRelease(staging, root);
  try {
    const prev = Bun.file(current);
    if (await prev.exists()) {
      /* touch current symlink for tests */
    }
  } catch {
    /* ignore */
  }
}