import type { Database } from "bun:sqlite";
import { refreshSubscriptionCacheAll, refreshSubscriptionCacheForToken } from "./subscriptionCache";

let refreshMutex: Promise<void> = Promise.resolve();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleSubscriptionCacheFullRefresh(
  db: Database,
  masterKey: Uint8Array,
  opts?: { debounceMs?: number },
): void {
  if (process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED === "1") return;
  const debounceMs = opts?.debounceMs ?? 500;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const work = () =>
      refreshSubscriptionCacheAll(db, masterKey).then(
        () => {},
        (err) => {
          console.warn("subscription cache refresh failed:", err);
        },
      );
    refreshMutex = refreshMutex.then(work, work);
  }, debounceMs);
}

export function scheduleSubscriptionCacheTokenRefresh(
  db: Database,
  masterKey: Uint8Array,
  token: string,
): void {
  if (process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED === "1") return;
  const work = () =>
    refreshSubscriptionCacheForToken(db, masterKey, token).then(
      () => {},
      (err) => {
        console.warn(`subscription cache refresh failed for token:`, err);
      },
    );
  refreshMutex = refreshMutex.then(work, work);
}

export function resetSubscriptionCacheSchedulerForTests(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  refreshMutex = Promise.resolve();
}