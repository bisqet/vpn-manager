import type { Database } from "bun:sqlite";
import {
  decryptProtectedField,
  deriveFieldKeys,
  encryptProtectedField,
  protectedValueNeedsEncryption,
  tokenLookupHash,
} from "../crypto/fieldCipher";

export type FieldCodec = ReturnType<typeof deriveFieldKeys>;

const codecByDb = new WeakMap<Database, FieldCodec>();

export function attachFieldCodec(db: Database, masterKey: Uint8Array): FieldCodec {
  const codec = deriveFieldKeys(masterKey);
  codecByDb.set(db, codec);
  return codec;
}

export function getFieldCodec(db: Database): FieldCodec | undefined {
  return codecByDb.get(db);
}

export function requireFieldCodec(db: Database): FieldCodec {
  const codec = codecByDb.get(db);
  if (!codec) {
    throw new Error("Database field codec is not attached (VPN_MANAGER_MASTER_KEY required)");
  }
  return codec;
}

export function encodeProtectedColumn(
  db: Database,
  columnAad: string,
  plaintext: string | null,
): string | null {
  if (plaintext === null) return null;
  const codec = codecByDb.get(db);
  if (!codec) {
    return plaintext;
  }
  return encryptProtectedField(codec.fieldKey, columnAad, plaintext);
}

export function decodeProtectedColumn(
  db: Database,
  columnAad: string,
  stored: string | null,
): string | null {
  if (stored === null) return null;
  const codec = codecByDb.get(db);
  if (!codec) {
    if (storedValueStillPlaintext(stored)) {
      return stored;
    }
    throw new Error("Database field codec is not attached (VPN_MANAGER_MASTER_KEY required)");
  }
  return decryptProtectedField(codec.fieldKey, columnAad, stored);
}

export function hashTokenForLookup(db: Database, token: string): string {
  const codec = codecByDb.get(db);
  if (!codec) {
    return token;
  }
  return tokenLookupHash(codec.lookupKey, token);
}

export function storedValueStillPlaintext(stored: string): boolean {
  return protectedValueNeedsEncryption(stored) && !stored.startsWith("enc:v1:");
}