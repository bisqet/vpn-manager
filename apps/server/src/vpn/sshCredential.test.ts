import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import {
  decodeSshCredential,
  decryptSshCredential,
  encodeSshKeyCredential,
  isSshKeyEnvelopePrefix,
  prepareProfileSshStorage,
  SSH_KEY_ENVELOPE_PREFIX,
  SshCredentialError,
  validateSshPrivateKey,
} from "./sshCredential";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";

/** Ephemeral ed25519 key generated for unit tests only (no passphrase). */
const TEST_ED25519_PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5LwAAAJA0IPS0NCD0
tAAAAAtzc2gtZWQyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5Lw
AAAEDMrBF/N9y+2HZMNENAewXqelRfidA/oIg71Susc955zgO8NCkWQuhoql0M7A8w8Fzf
h4WQYe/5G9yIFtXLrHkvAAAADXVidW50dUBjdXJzb3I=
-----END OPENSSH PRIVATE KEY-----
`;

describe("sshCredential envelope", () => {
  test("round trip encodes and decodes key material", () => {
    const envelope = encodeSshKeyCredential({ privateKey: TEST_ED25519_PRIVATE_KEY });
    expect(envelope.startsWith(SSH_KEY_ENVELOPE_PREFIX)).toBe(true);
    expect(isSshKeyEnvelopePrefix(envelope)).toBe(true);
    const decoded = decodeSshCredential(envelope);
    expect(decoded.kind).toBe("key");
    if (decoded.kind === "key") {
      expect(decoded.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
    }
  });

  test("password storage is not treated as envelope", () => {
    expect(decodeSshCredential("hunter2")).toEqual({ kind: "password", password: "hunter2" });
  });

  test("buildSsh2ConnectOptions uses key fields for key credential", () => {
    const decoded = decodeSshCredential(encodeSshKeyCredential({ privateKey: TEST_ED25519_PRIVATE_KEY }));
    expect(decoded.kind).toBe("key");
    const opts = buildSsh2ConnectOptions({
      host: "example.test",
      port: 22,
      username: "root",
      credential: decoded,
      knownHostsFile: undefined,
      readyTimeoutMs: 5000,
    });
    expect(opts.privateKey).toContain("BEGIN OPENSSH");
    expect(opts.password).toBeUndefined();
  });

  test("validation rejects public keys and prefix misuse", async () => {
    expect(() =>
      validateSshPrivateKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAA"),
    ).toThrow(SshCredentialError);
    await expect(
      prepareProfileSshStorage({ auth: "password", password: SSH_KEY_ENVELOPE_PREFIX + "x" }),
    ).rejects.toBeInstanceOf(SshCredentialError);
  });

  test("decryptSshCredential never exposes envelope in password mode via API DTO path", async () => {
    const masterKey = new Uint8Array(randomBytes(32));
    const stored = await prepareProfileSshStorage({
      auth: "key",
      privateKey: TEST_ED25519_PRIVATE_KEY,
    });
    const { ciphertext, nonce } = await encryptVpnPassword(masterKey, stored.plaintext);
    const decoded = await decryptSshCredential(masterKey, ciphertext, nonce);
    expect(decoded.kind).toBe("key");
  });
});