import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(input: string): Uint8Array {
  const cleaned = input.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function generateTotpSecretBase32(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

function hotp(secret: Uint8Array, counter: number, digits: number): string {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(4, counter >>> 0, false);
  const hmac = createHmac("sha1", secret).update(new Uint8Array(buf)).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return String(code % mod).padStart(digits, "0");
}

export function totpCode(secretBase32: string, timeMs = Date.now(), digits = 6, stepSec = 30): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timeMs / (stepSec * 1000));
  return hotp(key, counter, digits);
}

function codesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options?: { window?: number; timeMs?: number },
): boolean {
  const trimmed = code.replace(/\s+/g, "");
  if (!/^\d{6,8}$/.test(trimmed)) return false;
  const window = options?.window ?? 1;
  const timeMs = options?.timeMs ?? Date.now();
  const step = 30;
  const counter = Math.floor(timeMs / (step * 1000));
  for (let w = -window; w <= window; w++) {
    const expected = hotp(base32Decode(secretBase32), counter + w, trimmed.length);
    if (codesEqual(expected, trimmed)) return true;
  }
  return false;
}

export function buildOtpAuthUri(secretBase32: string, accountName: string, issuer = "VPN Manager"): string {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}