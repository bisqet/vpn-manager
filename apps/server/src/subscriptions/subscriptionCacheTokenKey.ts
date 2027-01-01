import { createHash } from "node:crypto";

/** Storage directory name for a subscription token (never the plaintext token). */
export function subscriptionCacheTokenDirKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}