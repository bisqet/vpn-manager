import { describe, expect, test } from "bun:test";
import type { SshExecFn } from "./sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  isNetworkUnreachableSshError,
} from "./mgmtTunnelTransport";
import { isSshTransportError } from "./sshTransportErrors";

describe("mgmtTunnelTransport SSH fallback", () => {
  const targetViaTunnel = buildProfileSshTarget(
    {
      host: "127.0.0.1",
      port: 22100,
      transport: "vless-reality",
      viaTunnel: true,
    },
    {
      host: "198.51.100.10",
      port: 22,
      user: "root",
      credential: { kind: "password", password: "pw" },
    },
  );

  test("falls back to direct SSH on Connection lost before handshake", async () => {
    const calls: Array<{ host: string; port: number }> = [];
    const sshExec: SshExecFn = async (args) => {
      calls.push({ host: args.host, port: args.port });
      if (args.host === "127.0.0.1") {
        throw new Error("Connection lost before handshake");
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const res = await execSshWithMgmtTunnelFallback(sshExec, targetViaTunnel, {
      remoteScript: "echo hi",
      timeoutMs: 5_000,
    });
    expect(res.code).toBe(0);
    expect(calls).toEqual([
      { host: "127.0.0.1", port: 22100 },
      { host: "198.51.100.10", port: 22 },
    ]);
  });

  test("does not fall back on authentication failure through tunnel", async () => {
    let attempts = 0;
    const sshExec: SshExecFn = async (args) => {
      attempts += 1;
      if (args.host === "127.0.0.1") {
        throw new Error("All configured authentication methods failed");
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    await expect(
      execSshWithMgmtTunnelFallback(sshExec, targetViaTunnel, {
        remoteScript: "true",
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/authentication methods failed/i);
    expect(attempts).toBe(1);
  });

  test("maxAttempts caps direct fallback retries", async () => {
    const calls: unknown[] = [];
    const sshExec: SshExecFn = async (args) => {
      calls.push(args.host);
      throw new Error("Connection lost before handshake");
    };
    await expect(
      execSshWithMgmtTunnelFallback(sshExec, targetViaTunnel, {
        remoteScript: "true",
        timeoutMs: 3_000,
        readyTimeoutMs: 50,
        maxAttempts: 2,
      }),
    ).rejects.toThrow();
    expect(calls.length).toBe(2);
  });

  test("classifies handshake errors as transport not auth", () => {
    expect(isSshTransportError("Connection lost before handshake")).toBe(true);
    expect(isNetworkUnreachableSshError("Connection lost before handshake")).toBe(true);
    expect(isSshTransportError("All configured authentication methods failed")).toBe(false);
  });
});