import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
// The `ssh2` package does not ship TypeScript declarations in this workspace.
// @ts-expect-error TS7016 -- `ConnectConfig` matches ssh2 `Client#connect` options.
import type { ConnectConfig } from "ssh2";
import type { DecodedSshCredential } from "./sshCredential";

type Ssh2HostVerifier = (
  hostKey: Buffer | string,
  verify: (permitted: boolean) => void,
) => void | boolean;

const pinnedHostKeysByHostPort = new Map<string, string>();

export type BuildSsh2ConnectOptionsInput = {
  host: string;
  port: number;
  username: string;
  credential: DecodedSshCredential;
  knownHostsFile: string | undefined;
  readyTimeoutMs: number;
};

export function buildSsh2ConnectOptions(
  input: BuildSsh2ConnectOptionsInput,
): ConnectConfig {
  const { host, port, username, credential, knownHostsFile, readyTimeoutMs } = input;

  const hostVerifier: Ssh2HostVerifier = (hostKey, verify) => {
    if (!Buffer.isBuffer(hostKey)) {
      verify(false);
      return;
    }

    if (knownHostsFile !== undefined) {
      let knownHostsText: string;
      try {
        knownHostsText = readFileSync(knownHostsFile, "utf8");
      } catch {
        verify(false);
        return;
      }

      const keyMaterialB64 = hostKey.toString("base64");
      verify(knownHostsText.includes(keyMaterialB64));
      return;
    }

    const mapKey = `${host}:${port}`;
    const fp = createHash("sha256").update(hostKey).digest("hex");
    const prev = pinnedHostKeysByHostPort.get(mapKey);
    if (prev === undefined) {
      pinnedHostKeysByHostPort.set(mapKey, fp);
      verify(true);
    } else {
      verify(prev === fp);
    }
  };

  const base = {
    host,
    port,
    username,
    readyTimeout: readyTimeoutMs,
    hostVerifier,
  };

  if (credential.kind === "key") {
    return {
      ...base,
      privateKey: credential.privateKey,
      ...(credential.passphrase ? { passphrase: credential.passphrase } : {}),
    };
  }

  return {
    ...base,
    password: credential.password,
  };
}
