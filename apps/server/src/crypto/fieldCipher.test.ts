import { describe, expect, test } from "bun:test";
import {
  decryptProtectedField,
  encryptProtectedField,
  deriveFieldKeys,
  tokenLookupHash,
} from "./fieldCipher";

const masterKey = new Uint8Array(32).fill(9);

describe("fieldCipher", () => {
  test("roundtrip with AAD", () => {
    const { fieldKey, lookupKey } = deriveFieldKeys(masterKey);
    const enc = encryptProtectedField(fieldKey, "relay_subscribers.token", "secret-token");
    const out = decryptProtectedField(fieldKey, "relay_subscribers.token", enc);
    expect(out).toBe("secret-token");
    expect(enc.startsWith("enc:v1:")).toBe(true);
    expect(tokenLookupHash(lookupKey, "secret-token")).toHaveLength(64);
  });

  test("empty string stays plaintext", () => {
    const { fieldKey } = deriveFieldKeys(masterKey);
    expect(encryptProtectedField(fieldKey, "relay_subscribers.xray_json", "")).toBe("");
  });
});