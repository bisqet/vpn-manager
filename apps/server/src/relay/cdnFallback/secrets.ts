import { randomHex } from "../keys";
import type { RelayPairSecrets } from "../types";

const VLESSENC_PREFIX = "mlkem768x25519plus.native";

function randomVlessencSegment(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

/** @deprecated Standalone CDN endpoint rows; relay pairs reuse exit vlessenc via ensureCdnFallbackSecrets. */
export function vlessencServerDecryption(segment: string): string {
  return `${VLESSENC_PREFIX}:${segment}`;
}

/** @deprecated Standalone CDN endpoint rows; relay pairs reuse exit vlessenc via ensureCdnFallbackSecrets. */
export function vlessencClientEncryption(segment: string): string {
  return `${VLESSENC_PREFIX}:${segment}`;
}

export function ensureCdnFallbackSecrets(secrets: RelayPairSecrets): {
  secrets: RelayPairSecrets;
  generated: boolean;
} {
  const edge = secrets.cdnEdgeTokenHex?.trim();
  let dec = secrets.cdnVlessencServerDecryption?.trim();
  let enc = secrets.cdnVlessencClientEncryption?.trim();
  dec = dec || secrets.exitXrayVlessencDecryption?.trim();
  enc = enc || secrets.exitXrayVlessencEncryption?.trim();
  if (edge && dec && enc) {
    if (
      dec === secrets.cdnVlessencServerDecryption?.trim() &&
      enc === secrets.cdnVlessencClientEncryption?.trim() &&
      edge === secrets.cdnEdgeTokenHex?.trim()
    ) {
      return { secrets, generated: false };
    }
    return {
      secrets: {
        ...secrets,
        cdnEdgeTokenHex: edge,
        cdnVlessencServerDecryption: dec,
        cdnVlessencClientEncryption: enc,
      },
      generated: false,
    };
  }
  if (!dec || !enc) {
    throw new Error("cdn fallback: missing vlessenc material (generate relay pair secrets first)");
  }
  return {
    secrets: {
      ...secrets,
      cdnEdgeTokenHex: edge ?? randomHex(16),
      cdnVlessencServerDecryption: dec,
      cdnVlessencClientEncryption: enc,
    },
    generated: true,
  };
}

export function maskSecret(value: string, visible = 4): string {
  const v = value.trim();
  if (v.length <= visible * 2) return "•".repeat(Math.min(v.length, 8));
  return `${v.slice(0, visible)}…${v.slice(-visible)}`;
}