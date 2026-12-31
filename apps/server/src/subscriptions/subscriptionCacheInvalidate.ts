import type { Database } from "bun:sqlite";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import {
  refreshSubscriptionCacheAll,
  removeSubscriptionCacheTokens,
  type SubscriptionCacheInvalidateOptions,
} from "./subscriptionCache";

export type { SubscriptionCacheInvalidateOptions };

/**
 * Single entry point for subscription cache invalidation.
 * Primary: full refresh on mutations; standbys: only when `allowStandby` (startup after DB sync).
 */
export async function invalidateSubscriptionCache(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  if (process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED === "1") return;

  const allowStandby = opts?.allowStandby === true;
  if (!isPrimaryPanel(db) && !allowStandby) {
    return;
  }

  if (opts?.revokeTokens && opts.revokeTokens.length > 0) {
    removeSubscriptionCacheTokens(opts.revokeTokens, opts.root);
  }

  return refreshSubscriptionCacheAll(db, masterKey, {
    root: opts?.root,
    throwOnError: true,
  });
}

let invalidationChain: Promise<void> = Promise.resolve();

/** Serialize cache rebuilds; surfaces failures to the caller on the primary path. */
export function enqueueSubscriptionCacheInvalidation(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  const work = () => invalidateSubscriptionCache(db, masterKey, opts);
  const next = invalidationChain.then(work, work);
  invalidationChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

export function resetSubscriptionCacheInvalidationForTests(): void {
  invalidationChain = Promise.resolve();
}