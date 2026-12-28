import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";

const SFTP_THRESHOLD_BYTES = 512 * 1024;

const sshTarget: ProfileSshTarget = {
  host: "198.51.100.44",
  port: 22,
  user: "root",
  credential: { kind: "password", password: "pw" },
  viaTunnel: false,
  direct: { host: "198.51.100.44", port: 22 },
};

const sftpUploadMock = mock(
  async (
    _args: unknown,
    files: { remotePath: string; content: Uint8Array }[],
    sshExec: SshExecFn,
  ) => {
    const res = await sshExec({
      host: "198.51.100.44",
      port: 22,
      user: "root",
      credential: { kind: "password", password: "pw" },
      remoteScript: "sha256 verify stub",
      timeoutMs: 60_000,
    });
    expect(res.code).toBe(0);
    expect(files[0]?.content.byteLength).toBeGreaterThanOrEqual(SFTP_THRESHOLD_BYTES);
  },
);

mock.module("../vpn/sshSftp", () => ({
  buildSftpUploadFn: () => sftpUploadMock,
}));

const { buildCopyFileToRemoteViaSsh } = await import("./panelTransferCopy");

afterEach(() => {
  sftpUploadMock.mockClear();
});

describe("buildCopyFileToRemoteViaSsh", () => {
  test("small file upload succeeds when ssh returns code 0", async () => {
    const dir = join("/tmp", `pt-copy-small-${Date.now()}`);
    const localPath = join(dir, "payload.bin");
    await mkdir(dir, { recursive: true });
    const body = Buffer.from("small-upload-payload");
    await writeFile(localPath, body);
    try {
    const sshExec: SshExecFn = async ({ remoteScript }) => {
      expect(remoteScript).toContain("base64 -d");
      return { code: 0, stdout: `${body.length}\n`, stderr: "" };
    };
    const copy = buildCopyFileToRemoteViaSsh(sshExec);
    await copy({
      ssh: sshTarget,
      localPath,
      remotePath: "/tmp/vpnmgr-upload-test.bin",
    });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("large file path passes ssh exec adapter that maps SshExecResult.code", async () => {
    const dir = join("/tmp", `pt-copy-large-${Date.now()}`);
    const localPath = join(dir, "big.bin");
    await mkdir(dir, { recursive: true });
    const big = Buffer.alloc(SFTP_THRESHOLD_BYTES + 1, 0xab);
    await writeFile(localPath, big);
    try {
      let adapterCalls = 0;
      const sshExec: SshExecFn = async () => {
        adapterCalls += 1;
        return { code: 0, stdout: "", stderr: "" };
      };
      const copy = buildCopyFileToRemoteViaSsh(sshExec);
      await copy({
        ssh: sshTarget,
        localPath,
        remotePath: "/tmp/vpnmgr-big-upload.bin",
      });
      expect(sftpUploadMock).toHaveBeenCalledTimes(1);
      expect(adapterCalls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});