import { decryptVpnPassword, encryptVpnPassword } from "../crypto/vpnSecret";
import type { RelayPairSecrets } from "./types";

export async function encryptRelaySecrets(
  masterKey: Uint8Array,
  secrets: RelayPairSecrets,
): Promise<{ ciphertext: Uint8Array; nonce: Uint8Array }> {
  return encryptVpnPassword(masterKey, JSON.stringify(secrets));
}

export async function decryptRelaySecrets(
  masterKey: Uint8Array,
  ciphertext: Uint8Array,
  nonce: Uint8Array,
): Promise<RelayPairSecrets> {
  const json = await decryptVpnPassword(masterKey, ciphertext, nonce);
  return JSON.parse(json) as RelayPairSecrets;
}