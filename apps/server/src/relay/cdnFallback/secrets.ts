import { generateVlessencKeyPairSync, randomHex } from "../keys";
import type { RelayPairSecrets } from "../types";

export function hasUsableCdnVlessenc(dec?: string | null, enc?: string | null): boolean {
  const d = dec?.trim() ?? "";
  const e = enc?.trim() ?? "";
  if (!d || !e) return false;
  if (d.includes(":") || e.includes(":")) return false;
  return true;
}

export function ensureCdnFallbackSecrets(secrets: RelayPairSecrets): {
  secrets: RelayPairSecrets;
  generated: boolean;
} {
  const next: RelayPairSecrets = { ...secrets };
  let generated = false;

  if (!next.cdnEdgeTokenHex?.trim()) {
    next.cdnEdgeTokenHex = randomHex(16);
    generated = true;
  }

  if (!hasUsableCdnVlessenc(next.cdnVlessencServerDecryption, next.cdnVlessencClientEncryption)) {
    const pair = generateVlessencKeyPairSync();
    next.cdnVlessencServerDecryption = pair.decryption;
    next.cdnVlessencClientEncryption = pair.encryption;
    generated = true;
  }

  if (
    !generated ||
    (next.cdnEdgeTokenHex === secrets.cdnEdgeTokenHex &&
      next.cdnVlessencServerDecryption === secrets.cdnVlessencServerDecryption &&
      next.cdnVlessencClientEncryption === secrets.cdnVlessencClientEncryption)
  ) {
    return { secrets, generated: false };
  }
  return { secrets: next, generated: true };
}

export function maskSecret(value: string, visible = 4): string {
  const v = value.trim();
  if (v.length <= visible * 2) return "•".repeat(Math.min(v.length, 8));
  return `${v.slice(0, visible)}…${v.slice(-visible)}`;
}