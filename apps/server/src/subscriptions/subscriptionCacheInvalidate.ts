import type { Database } from "bun:sqlite";
import { isPrimaryPanel } from "../panel/controlPlaneDb";
import {
  refreshSubscriptionCacheAll,
  removeSubscriptionCacheTokens,
  subscriptionCacheWritesEnabled,
  type SubscriptionCacheInvalidateOptions,
} from "./subscriptionCache";
import { logSubscriptionCacheError } from "./subscriptionCacheLog";

export type { SubscriptionCacheInvalidateOptions };
export { logSubscriptionCacheError } from "./subscriptionCacheLog";

/** Synchronous token removal from the active release (safe when writes are enabled). */
export function revokeSubscriptionCacheTokensNow(
  tokens: string[],
  root?: string,
): void {
  if (!subscriptionCacheWritesEnabled() || tokens.length === 0) return;
  try {
    removeSubscriptionCacheTokens(tokens, root);
  } catch (err) {
    logSubscriptionCacheError("revoke", err);
  }
}

/**
 * Single entry point for subscription cache invalidation.
 * Primary: full refresh on mutations; standbys: only when `allowStandby` (startup after DB sync).
 */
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

/** Serialize cache rebuilds; never throws to callers (errors are logged). */
export function enqueueSubscriptionCacheInvalidation(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions,
): Promise<{ tokenCount: number; releaseId: string } | void> {
  if (!subscriptionCacheWritesEnabled()) {
    return Promise.resolve();
  }

  if (opts?.revokeTokens && opts.revokeTokens.length > 0) {
    revokeSubscriptionCacheTokensNow(opts.revokeTokens, opts.root);
  }

  const work = () =>
    invalidateSubscriptionCache(db, masterKey, {
      ...opts,
      revokeTokens: undefined,
    });

  const next = invalidationChain.then(work, work);
  invalidationChain = next.then(
    () => {},
    (err) => {
      logSubscriptionCacheError("invalidate-chain", err);
    },
  );
  return next;
}

export function resetSubscriptionCacheInvalidationForTests(): void {
  invalidationChain = Promise.resolve();
}