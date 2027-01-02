import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../vpn/sshSftp";
import { desiredFileSha256 } from "./relayRemoteSha256";

describe("desiredFileSha256", () => {
  test("hashes the exact uploaded bytes, including configs without a trailing newline", () => {
    const raw = '{"route":{"final":"direct"}}';
    expect(desiredFileSha256(raw)).toBe(sha256Hex(raw));
    expect(desiredFileSha256(`${raw}\n`)).toBe(sha256Hex(`${raw}\n`));
  });
});
