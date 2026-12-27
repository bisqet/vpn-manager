import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export const FIELD_ENC_PREFIX = "enc:v1:";

const ALGO = "aes-256-gcm";
const NONCE_LEN = 12;
const TAG_LEN = 16;

export type DerivedFieldKeys = {
  fieldKey: Buffer;
  lookupKey: Buffer;
};

export function deriveFieldKeys(masterKey: Uint8Array): DerivedFieldKeys {
  const ikm = Buffer.from(masterKey);
  const fieldKey = hkdfSync("sha256", ikm, Buffer.alloc(0), "vpn-manager/field/v1", 32);
  const lookupKey = hkdfSync("sha256", ikm, Buffer.alloc(0), "vpn-manager/lookup/v1", 32);
  return {
    fieldKey: Buffer.isBuffer(fieldKey) ? fieldKey : Buffer.from(fieldKey),
    lookupKey: Buffer.isBuffer(lookupKey) ? lookupKey : Buffer.from(lookupKey),
  };
}

export function tokenLookupHash(lookupKey: Buffer, token: string): string {
  return createHmac("sha256", lookupKey).update(token, "utf8").digest("hex");
}

/** Values that stay plaintext at rest (column defaults / empty). */
export function protectedPlaintextPassthrough(value: string): boolean {
  return value === "" || value === "{}";
}

export function protectedValueNeedsEncryption(value: string): boolean {
  return !protectedPlaintextPassthrough(value);
}

export function isFieldEncrypted(stored: string): boolean {
  return stored.startsWith(FIELD_ENC_PREFIX);
}

export function encryptProtectedField(fieldKey: Buffer, aad: string, plaintext: string): string {
  if (!protectedValueNeedsEncryption(plaintext)) {
    return plaintext;
  }
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv(ALGO, fieldKey, nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([nonce, encrypted, tag]);
  return FIELD_ENC_PREFIX + blob.toString("base64");
}

export function decryptProtectedField(fieldKey: Buffer, aad: string, stored: string): string {
  if (protectedPlaintextPassthrough(stored)) {
    return stored;
  }
  if (!isFieldEncrypted(stored)) {
    throw new Error(`Protected field ${aad} is not encrypted`);
  }
  const raw = Buffer.from(stored.slice(FIELD_ENC_PREFIX.length), "base64");
  if (raw.length < NONCE_LEN + TAG_LEN) {
    throw new Error(`Protected field ${aad} has invalid ciphertext`);
  }
  const nonce = raw.subarray(0, NONCE_LEN);
  const tag = raw.subarray(raw.length - TAG_LEN);
  const ciphertext = raw.subarray(NONCE_LEN, raw.length - TAG_LEN);
  const decipher = createDecipheriv(ALGO, fieldKey, nonce, { authTagLength: TAG_LEN });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}