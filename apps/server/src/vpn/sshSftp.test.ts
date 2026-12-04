import { describe, expect, test } from "bun:test";
import { sha256Hex } from "./sshSftp";

describe("sshSftp", () => {
  test("sha256Hex", () => {
    expect(sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });
});