import type { Database } from "bun:sqlite";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import {
  bumpSubscriptionCacheGeneration,
  clearActiveSubscriptionCacheRelease,
  refreshSubscriptionCacheAll,
  removeSubscriptionCacheTokens,
  subscriptionCacheRootFromEnv,
  subscriptionCacheWritesEnabled,
  type SubscriptionCacheInvalidateOptions,
} from "./subscriptionCache";
import { logSubscriptionCacheError } from "./subscriptionCacheLog";

export type { SubscriptionCacheInvalidateOptions };
export { logSubscriptionCacheError } from "./subscriptionCacheLog";

export type SubscriptionCacheMutationSync = {
  root?: string;
  revokeTokens?: string[];
  clearActiveRelease?: boolean;
};

/**
 * Synchronous invalidation: bump monotonic generation, then revoke tokens or clear the active release.
 * Call immediately after the DB transaction commits.
 */
export function syncSubscriptionCacheMutation(opts?: SubscriptionCacheMutationSync): number {
  if (!subscriptionCacheWritesEnabled()) return 0;
  const root = opts?.root ?? subscriptionCacheRootFromEnv();
  const generation = bumpSubscriptionCacheGeneration(root);
  if (opts?.clearActiveRelease) {
    clearActiveSubscriptionCacheRelease(root);
  } else if (opts?.revokeTokens && opts.revokeTokens.length > 0) {
    removeSubscriptionCacheTokens(opts.revokeTokens, root);
  }
  return generation;
}

/** @deprecated Use syncSubscriptionCacheMutation({ revokeTokens }) */
export function revokeSubscriptionCacheTokensNow(
  tokens: string[],
  root?: string,
): void {
  syncSubscriptionCacheMutation({ root, revokeTokens: tokens });
}

export async function invalidateSubscriptionCache(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  if (!subscriptionCacheWritesEnabled()) return;

  const allowStandby = opts?.allowStandby === true;
  if (!isPrimaryPanel(db) && !allowStandby) {
    return;
  }

  return refreshSubscriptionCacheAll(db, masterKey, {
    root: opts?.root,
    throwOnError: false,
  });
}

let invalidationChain: Promise<void> = Promise.resolve();

function enqueueSubscriptionCacheRebuild(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  const work = () => invalidateSubscriptionCache(db, masterKey, opts);
  const next = invalidationChain.then(work, work);
  invalidationChain = next.then(
    () => {},
    (err) => {
      logSubscriptionCacheError("invalidate-chain", err);
    },
  );
  return next;
}

/**
 * After a DB mutation: bump generation (and optional active-cache sync), then schedule rebuild.
 */
export function afterSubscriptionCacheMutation(
  db: Database,
  masterKey: Uint8Array,
  sync?: SubscriptionCacheMutationSync,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  if (!subscriptionCacheWritesEnabled()) {
    return Promise.resolve();
  }
  syncSubscriptionCacheMutation(sync);
  return enqueueSubscriptionCacheRebuild(db, masterKey, opts);
}

/** Schedule rebuild only (generation must already have been bumped synchronously). */
export function enqueueSubscriptionCacheInvalidation(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  if (!subscriptionCacheWritesEnabled()) {
    return Promise.resolve();
  }
  return enqueueSubscriptionCacheRebuild(db, masterKey, opts);
}

let trafficInvalidateTimer: ReturnType<typeof setTimeout> | null = null;
let trafficInvalidatePending: { db: Database; masterKey: Uint8Array } | null = null;

export function subscriptionCacheTrafficDebounceMs(): number {
  const raw = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_TRAFFIC_DEBOUNCE_SEC?.trim();
  const sec = raw ? Number(raw) : 60;
  return Number.isFinite(sec) && sec > 0 ? Math.floor(sec * 1000) : 60_000;
}

/** Trailing debounced rebuild for traffic-driven Subscription-Userinfo changes (call after reconcileUserLimits). */
export function afterSubscriptionCacheTrafficMutation(
  db: Database,
  masterKey: Uint8Array,
  affectsSubscriptionUserinfo: boolean,
): void {
  if (!subscriptionCacheWritesEnabled() || !affectsSubscriptionUserinfo) return;
  trafficInvalidatePending = { db, masterKey };
  if (trafficInvalidateTimer) {
    clearTimeout(trafficInvalidateTimer);
  }
  trafficInvalidateTimer = setTimeout(() => {
    trafficInvalidateTimer = null;
    const pending = trafficInvalidatePending;
    trafficInvalidatePending = null;
    if (!pending) return;
    void afterSubscriptionCacheMutation(pending.db, pending.masterKey);
  }, subscriptionCacheTrafficDebounceMs());
}

export function resetSubscriptionCacheInvalidationForTests(): void {
  invalidationChain = Promise.resolve();
  if (trafficInvalidateTimer) {
    clearTimeout(trafficInvalidateTimer);
    trafficInvalidateTimer = null;
  }
  trafficInvalidatePending = null;
}