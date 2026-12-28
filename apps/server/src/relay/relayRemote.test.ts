import { describe, expect, test } from "bun:test";
import { fetchRemoteFiles } from "./relayRemote";
import type { SshExecFn } from "../vpn/sshExec";

function encodeFile(path: string, body: string): string {
  const bytes = Buffer.byteLength(body, "utf8");
  return `___FILE___${path}___\n___BYTES___${bytes}___\n${body}___END___\n___FETCH_DONE___`;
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
      return { code: 0, stdout: encodeFile("/big/file", big), stderr: "" };
    };
    const files = await fetchRemoteFiles(
      sshExec,
      { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } },
      ["/big/file"],
    );
    expect(files["/big/file"]?.length).toBe(1_100_000);
  });

  test("throws when end marker missing (truncated capture)", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: "___FILE___/partial___\n___BYTES___10___\n12345\n___FETCH_DONE___",
      stderr: "",
    });
    await expect(
      fetchRemoteFiles(sshExec, { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } }, ["/partial"]),
    ).rejects.toThrow(/missing ___END___/);
  });

  test("does not treat decoy path markers inside file bodies as file boundaries", async () => {
    const decoy = "noise ___FILE___/etc/vpn-relay/fast.json___\n___BYTES___1___\nx";
    const realBody = '{"ok":true}';
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: `${encodeFile("/decoy.txt", decoy)}\n${encodeFile("/etc/vpn-relay/fast.json", realBody)}`,
      stderr: "",
    });
    const files = await fetchRemoteFiles(
      sshExec,
      { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } },
      ["/decoy.txt", "/etc/vpn-relay/fast.json"],
    );
    expect(files["/etc/vpn-relay/fast.json"]).toBe(realBody);
    expect(files["/decoy.txt"]).toBe(decoy);
  });

  test("parses markers with CRLF line endings", async () => {
    const body = "# synthetic\r\n";
    const encoded = `___FILE___/crlf___\r\n___BYTES___${Buffer.byteLength(body, "utf8")}___\r\n${body}___END___\r\n___FETCH_DONE___`;
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: encoded,
      stderr: "",
    });
    const files = await fetchRemoteFiles(
      sshExec,
      { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } },
      ["/crlf"],
      120_000,
      { requirePaths: ["/crlf"] },
    );
    expect(files["/crlf"]).toBe(body);
  });

  test("throws on non-zero SSH exit", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 1,
      stdout: "",
      stderr: "permission denied",
    });
    await expect(
      fetchRemoteFiles(sshExec, { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } }, ["/x"]),
    ).rejects.toThrow(/SSH exit 1/);
  });

  test("throws when fetch done sentinel missing", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: `___MISSING___/x___`,
      stderr: "",
    });
    await expect(
      fetchRemoteFiles(sshExec, { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } }, ["/x"]),
    ).rejects.toThrow(/FETCH_DONE/);
  });

  test("throws on byte count mismatch", async () => {
    const sshExec: SshExecFn = async () => ({
      code: 0,
      stdout: "___FILE___/bad___\n___BYTES___999___\nshort___END___\n___FETCH_DONE___",
      stderr: "",
    });
    await expect(
      fetchRemoteFiles(
        sshExec,
        { host: "h", port: 22, user: "u", credential: { kind: "password", password: "p" } },
        ["/bad"],
        120_000,
        { requirePaths: ["/bad"] },
      ),
    ).rejects.toThrow(/size mismatch/);
  });
});