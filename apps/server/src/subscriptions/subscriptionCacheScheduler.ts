import type { Database } from "bun:sqlite";
import {
  afterSubscriptionCacheMutation,
  type SubscriptionCacheInvalidateOptions,
} from "./subscriptionCacheInvalidate";

/** @deprecated Use afterSubscriptionCacheMutation from subscriptionCacheInvalidate */
export function scheduleSubscriptionCacheFullRefresh(
  db: Database,
  masterKey: Uint8Array,
  opts?: SubscriptionCacheInvalidateOptions & { debounceMs?: number },
): void {
  void afterSubscriptionCacheMutation(db, masterKey, undefined, opts);
}

export { resetSubscriptionCacheInvalidationForTests as resetSubscriptionCacheSchedulerForTests } from "./subscriptionCacheInvalidate";