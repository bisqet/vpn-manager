import { randomHex } from "../keys";
import type { RelayPairSecrets } from "../types";

const VLESSENC_PREFIX = "mlkem768x25519plus.native";

function randomVlessencSegment(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

export function vlessencServerDecryption(segment: string): string {
  return `${VLESSENC_PREFIX}:${segment}`;
}

export function vlessencClientEncryption(segment: string): string {
  return `${VLESSENC_PREFIX}:${segment}`;
}

export function ensureCdnFallbackSecrets(secrets: RelayPairSecrets): {
  secrets: RelayPairSecrets;
  generated: boolean;
} {
  const edge = secrets.cdnEdgeTokenHex?.trim();
  const dec = secrets.cdnVlessencServerDecryption?.trim();
  const enc = secrets.cdnVlessencClientEncryption?.trim();
  if (edge && dec && enc) {
    return { secrets, generated: false };
  }
  const serverSeg = randomVlessencSegment();
  const clientSeg = randomVlessencSegment();
  return {
    secrets: {
      ...secrets,
      cdnEdgeTokenHex: edge ?? randomHex(16),
      cdnVlessencServerDecryption: dec ?? vlessencServerDecryption(serverSeg),
      cdnVlessencClientEncryption: enc ?? vlessencClientEncryption(clientSeg),
    },
    generated: true,
  };
}

export function maskSecret(value: string, visible = 4): string {
  const v = value.trim();
  if (v.length <= visible * 2) return "•".repeat(Math.min(v.length, 8));
  return `${v.slice(0, visible)}…${v.slice(-visible)}`;
}