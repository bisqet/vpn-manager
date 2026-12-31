import type { Database } from "bun:sqlite";
import {
  enqueueSubscriptionCacheInvalidation,
  type SubscriptionCacheInvalidateOptions,
} from "./subscriptionCacheInvalidate";

/** @deprecated Use enqueueSubscriptionCacheInvalidation from subscriptionCacheInvalidate */
export function scheduleSubscriptionCacheFullRefresh(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions & { debounceMs?: number },
): void {
  void enqueueSubscriptionCacheInvalidation(db, masterKey, opts);
}

export { resetSubscriptionCacheInvalidationForTests as resetSubscriptionCacheSchedulerForTests } from "./subscriptionCacheInvalidate";