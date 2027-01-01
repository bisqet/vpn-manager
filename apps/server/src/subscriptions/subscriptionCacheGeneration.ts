import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { subscriptionCacheStateDir } from "./subscriptionCache";

const GENERATION_FILE = "invalidation-generation";

const memoryGeneration = new Map<string, number>();

function generationPath(root: string): string {
  return join(subscriptionCacheStateDir(root), GENERATION_FILE);
}

export function readSubscriptionCacheGeneration(root: string): number {
  const cached = memoryGeneration.get(root);
  if (cached != null) return cached;
  try {
    const n = Number.parseInt(readFileSync(generationPath(root), "utf8").trim(), 10);
    if (Number.isFinite(n) && n >= 0) {
      memoryGeneration.set(root, n);
      return n;
    }
  } catch {
    /* first use */
  }
  memoryGeneration.set(root, 0);
  return 0;
}

export function bumpSubscriptionCacheGeneration(root: string): number {
  const next = readSubscriptionCacheGeneration(root) + 1;
  mkdirSync(subscriptionCacheStateDir(root), { recursive: true });
  writeFileSync(generationPath(root), `${next}\n`, { mode: 0o640 });
  memoryGeneration.set(root, next);
  return next;
}

export function resetSubscriptionCacheGenerationForTests(root?: string): void {
  if (root) memoryGeneration.delete(root);
  else memoryGeneration.clear();
}