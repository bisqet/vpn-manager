import { describe, expect, test } from "bun:test";
import { fetchRemoteFiles } from "./relayRemote";
import type { SshExecFn } from "../vpn/sshExec";

function encodeFile(path: string, body: string): string {
  const bytes = Buffer.byteLength(body, "utf8");
  return `___FILE___${path}___\n___BYTES___${bytes}___\n${body}___END___`;
}

describe("fetchRemoteFiles", () => {
  test("reads payloads larger than default ssh capture limit", async () => {
    const big = "x".repeat(1_100_000);
    const sshExec: SshExecFn = async ({ remoteScript, stdoutLimit }) => {
      expect(stdoutLimit).toBe(0);
      if (remoteScript.includes("/big/file")) {
        return {
          code: 0,
          stdout: encodeFile("/big/file", big),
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

  test("throws when end marker missing (truncated capture)", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: "___FILE___/partial___\n___BYTES___10___\n12345",
      stderr: "",
    });
    await expect(
      fetchRemoteFiles(sshExec, { host: "h", port: 22, user: "u", password: "p" }, ["/partial"]),
    ).rejects.toThrow(/missing ___END___/);
  });

  test("throws on byte count mismatch", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: "___FILE___/bad___\n___BYTES___999___\nshort___END___",
      stderr: "",
    });
    await expect(
      fetchRemoteFiles(
        sshExec,
        { host: "h", port: 22, user: "u", password: "p" },
        ["/bad"],
        120_000,
        { requirePaths: ["/bad"] },
      ),
    ).rejects.toThrow(/size mismatch/);
  });
});