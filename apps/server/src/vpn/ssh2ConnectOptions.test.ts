import { describe, expect, test } from "bun:test";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";
import { passwordSshCredential } from "./sshCredential";

describe("buildSsh2ConnectOptions", () => {
  test("when knownHostsFile is set, hostVerifier is defined", () => {
    const o = buildSsh2ConnectOptions({
      host: "h.example",
      port: 22,
      username: "root",
      credential: passwordSshCredential("pw"),
      knownHostsFile: "/tmp/nonexistent-for-this-test",
      readyTimeoutMs: 5000,
    });
    expect(typeof o.hostVerifier).toBe("function");
  });

  test("when knownHostsFile is unset, hostVerifier still defined (accept path)", () => {
    const o = buildSsh2ConnectOptions({
      host: "h.example",
      port: 22,
      username: "root",
      credential: passwordSshCredential("pw"),
      knownHostsFile: undefined,
      readyTimeoutMs: 5000,
    });
    expect(typeof o.hostVerifier).toBe("function");
    expect(o.host).toBe("h.example");
    expect(o.port).toBe(22);
    expect(o.username).toBe("root");
    expect(o.password).toBe("pw");
  });

  test("key credential sets privateKey and omits password", () => {
    const o = buildSsh2ConnectOptions({
      host: "h.example",
      port: 22,
      username: "root",
      credential: { kind: "key", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n" },
      knownHostsFile: undefined,
      readyTimeoutMs: 5000,
    });
    expect(o.privateKey).toContain("BEGIN OPENSSH");
    expect(o.password).toBeUndefined();
  });
});