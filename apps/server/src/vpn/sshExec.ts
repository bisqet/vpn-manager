// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { Client } from "ssh2";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";
import type { DecodedSshCredential } from "./sshCredential";
import { collectSshExecStreamOutput, type ExecStreamLike } from "./sshExecStream";

export type SshExecArgs = {
  host: string;
  port: number;
  user: string;
  credential: DecodedSshCredential;
  remoteScript: string;
  timeoutMs: number;
  /** SSH handshake ready timeout (defaults to min(60s, timeoutMs)). */
  readyTimeoutMs?: number;
  knownHostsFile?: string;
  /** Max stdout/stderr bytes captured; 0 = unlimited (for large file fetches). */
  stdoutLimit?: number;
};

export type SshExecResult = { code: number; stdout: string; stderr: string };

export type SshExecFn = (args: SshExecArgs) => Promise<SshExecResult>;

/** Handshake timeout; full phase budget is {@link SshExecArgs.timeoutMs}. */
const SSH_READY_TIMEOUT_MS = 60_000;

/**
 * Default SSH executor for remote bash scripts (setup / teardown).
 * Uses the **`ssh2`** package (installed via `bun install`); no system `sshpass` binary.
 */
export function buildSshExecUsingSpawn(): SshExecFn {
  return (args) =>
    new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;

      function finish(err: Error | null, result: SshExecResult | null) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          conn.end();
        } catch {
          /* ignore */
        }
        if (err) {
          reject(err);
        } else if (result) {
          resolve(result);
        }
      }

      const timer = setTimeout(() => {
        finish(new Error(`SSH timed out after ${args.timeoutMs}ms`), null);
      }, args.timeoutMs);

      conn.on("ready", () => {
        conn.exec("bash -s", (err: Error | undefined, stream: ExecStreamLike) => {
          if (err) {
            finish(err, null);
            return;
          }

          collectSshExecStreamOutput(stream, args)
            .then((result) => finish(null, result))
            .catch((streamErr: Error) => finish(streamErr, null));

          stream.write(args.remoteScript);
          stream.end();
        });
      });

      conn.on("error", (e: Error) => {
        finish(e, null);
      });

      const readyCap = args.readyTimeoutMs ?? Math.min(SSH_READY_TIMEOUT_MS, args.timeoutMs);
      conn.connect(
        buildSsh2ConnectOptions({
          host: args.host,
          port: args.port,
          username: args.user,
          credential: args.credential,
          knownHostsFile: args.knownHostsFile,
          readyTimeoutMs: readyCap,
        }),
      );
    });
}
