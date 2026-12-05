import { describe, expect, test } from "bun:test";
import { fetchRemoteFiles } from "./relayRemote";
import type { SshExecFn } from "../vpn/sshExec";

describe("fetchRemoteFiles", () => {
  test("reads payloads larger than default ssh capture limit", async () => {
    const big = "x".repeat(1_100_000);
    const sshExec: SshExecFn = async ({ remoteScript, stdoutLimit }) => {
      expect(stdoutLimit).toBe(0);
      if (remoteScript.includes("/big/file")) {
        return {
          code: 0,
          stdout: `___FILE___/big/file___\n${big}___END___`,
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const files = await fetchRemoteFiles(
      sshExec,
      { host: "h", port: 22, user: "u", password: "p" },
      ["/big/file"],
    );
    expect(files["/big/file"]?.length).toBe(1_100_000);
  });
});