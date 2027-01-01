export function logSubscriptionCacheError(phase: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`subscription-cache ${phase}: ${detail}`);
}