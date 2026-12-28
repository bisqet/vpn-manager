// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { utils as ssh2Utils } from "ssh2";
import { decryptVpnPassword } from "../crypto/vpnSecret";

export const SSH_KEY_ENVELOPE_PREFIX = "vpn-manager-ssh-key:v1:";

const MAX_SSH_PRIVATE_KEY_BYTES = 16 * 1024;

export type DecodedSshCredential =
  | { kind: "password"; password: string }
  | { kind: "key"; privateKey: string; passphrase?: string };

export type SshAuthMethod = "password" | "key";

export function passwordSshCredential(password: string): DecodedSshCredential {
  return { kind: "password", password };
}

export function isSshKeyEnvelopePrefix(value: string): boolean {
  return value.startsWith(SSH_KEY_ENVELOPE_PREFIX);
}

export type EncodeSshKeyInput = {
  privateKey: string;
  passphrase?: string;
};

export function encodeSshKeyCredential(input: EncodeSshKeyInput): string {
  const payload = JSON.stringify({
    privateKey: normalizePrivateKeyText(input.privateKey),
    ...(input.passphrase !== undefined && input.passphrase.length > 0
      ? { passphrase: input.passphrase }
      : {}),
  });
  return `${SSH_KEY_ENVELOPE_PREFIX}${Buffer.from(payload, "utf8").toString("base64")}`;
}

export function decodeSshCredential(stored: string): DecodedSshCredential {
  if (!isSshKeyEnvelopePrefix(stored)) {
    return { kind: "password", password: stored };
  }

  const b64 = stored.slice(SSH_KEY_ENVELOPE_PREFIX.length);
  let parsed: unknown;
  try {
    const json = Buffer.from(b64, "base64").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    throw new SshCredentialError("Invalid SSH key credential envelope");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new SshCredentialError("Invalid SSH key credential envelope");
  }

  const privateKey = (parsed as { privateKey?: unknown }).privateKey;
  if (typeof privateKey !== "string" || privateKey.length === 0) {
    throw new SshCredentialError("SSH private key is required");
  }

  const passphraseRaw = (parsed as { passphrase?: unknown }).passphrase;
  const passphrase =
    passphraseRaw === undefined || passphraseRaw === null
      ? undefined
      : typeof passphraseRaw === "string"
        ? passphraseRaw
        : (() => {
            throw new SshCredentialError("Invalid SSH key passphrase");
          })();

  return {
    kind: "key",
    privateKey: normalizePrivateKeyText(privateKey),
    ...(passphrase !== undefined && passphrase.length > 0 ? { passphrase } : {}),
  };
}

export class SshCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshCredentialError";
  }
}

function normalizePrivateKeyText(text: string): string {
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return lf.endsWith("\n") ? lf : `${lf}\n`;
}

export function validateSshPrivateKey(privateKey: string, passphrase?: string): void {
  const normalized = normalizePrivateKeyText(privateKey);
  const byteLen = Buffer.byteLength(normalized, "utf8");
  if (byteLen > MAX_SSH_PRIVATE_KEY_BYTES) {
    throw new SshCredentialError("SSH private key is too large");
  }

  const trimmed = normalized.trim();
  if (
    trimmed.startsWith("ssh-ed25519 ") ||
    trimmed.startsWith("ssh-rsa ") ||
    trimmed.startsWith("ecdsa-sha2-") ||
    trimmed.startsWith("ssh-dss ")
  ) {
    throw new SshCredentialError("A private key is required, not a public key");
  }

  const parsed = ssh2Utils.parseKey(normalized, passphrase);
  if (parsed instanceof Error) {
    const msg = parsed.message.toLowerCase();
    if (msg.includes("passphrase")) {
      throw new SshCredentialError("SSH private key passphrase is incorrect or required");
    }
    throw new SshCredentialError("SSH private key could not be parsed");
  }

}

export async function decryptSshCredential(
  masterKey: Uint8Array,
  ciphertext: Uint8Array,
  nonce: Uint8Array,
): Promise<DecodedSshCredential> {
  const plaintext = await decryptVpnPassword(masterKey, ciphertext, nonce);
  return decodeSshCredential(plaintext);
}

export async function prepareProfileSshStorage(
  input:
    | { auth: "password"; password: string }
    | { auth: "key"; privateKey: string; passphrase?: string },
): Promise<{ plaintext: string; sshAuthMethod: SshAuthMethod }> {
  if (input.auth === "password") {
    if (isSshKeyEnvelopePrefix(input.password)) {
      throw new SshCredentialError("SSH password cannot use the key credential prefix");
    }
    return { plaintext: input.password, sshAuthMethod: "password" };
  }

  validateSshPrivateKey(input.privateKey, input.passphrase);
  return {
    plaintext: encodeSshKeyCredential({
      privateKey: input.privateKey,
      passphrase: input.passphrase,
    }),
    sshAuthMethod: "key",
  };
}
