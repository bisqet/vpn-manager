import { describe, expect, test } from "bun:test";
import { buildSshExecUsingSpawn } from "./sshExec";

describe("sshExec capture limits", () => {
  test.skipIf(process.env.CI !== "true" || !process.env.RUN_SSH_CAPTURE_LIVE)(
    "default limit throws when stdout is too large",
    async () => {
      const exec = buildSshExecUsingSpawn();
      await expect(
        exec({
          host: "127.0.0.1",
          port: 22,
          user: "u",
          credential: { kind: "password", password: "p" },
          timeoutMs: 1_000,
          remoteScript: 'python3 -c "print(\\\"x\\\" * 20000)"',
        }),
      ).rejects.toThrow(/exceeded capture limit/);
    },
  );
});