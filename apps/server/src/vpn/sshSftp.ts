// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { Client } from "ssh2";
import { createHash } from "node:crypto";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";
import type { SshExecFn } from "./sshExec";

export type SshConnArgs = {
  host: string;
  port: number;
  user: string;
  password: string;
  timeoutMs: number;
  knownHostsFile?: string;
};

export type SftpUploadFile = {
  remotePath: string;
  content: string | Uint8Array;
  mode?: number;
  /** When set, applied after upload (e.g. `0:0`). */
  owner?: string;
};

export function sha256Hex(content: string | Uint8Array): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  return createHash("sha256").update(buf).digest("hex");
}

type SftpSession = {
  mkdir: (path: string, cb: (err: Error | undefined) => void) => void;
  open: (
    path: string,
    mode: string,
    cb: (err: Error | undefined, handle: Buffer) => void,
  ) => void;
  write: (
    handle: Buffer,
    buf: Buffer,
    offset: number,
    len: number,
    pos: number,
    cb: (err: Error | undefined) => void,
  ) => void;
  close: (handle: Buffer, cb: (err: Error | undefined) => void) => void;
};

function mkdirP(sftp: SftpSession, dir: string): Promise<void> {
  const parts = dir.split("/").filter(Boolean);
  let acc = dir.startsWith("/") ? "" : "";
  return parts.reduce(
    (chain, part) => {
      acc = acc ? `${acc}/${part}` : `/${part}`;
      const path = acc;
      return chain.then(
        () =>
          new Promise<void>((res) => {
            sftp.mkdir(path, () => res());
          }),
      );
    },
    Promise.resolve(),
  );
}

function writeFile(sftp: SftpSession, path: string, buf: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.open(path, "w", (err, handle) => {
      if (err) {
        reject(err);
        return;
      }
      sftp.write(handle, buf, 0, buf.length, 0, (wErr) => {
        if (wErr) {
          reject(wErr);
          return;
        }
        sftp.close(handle, (cErr) => (cErr ? reject(cErr) : resolve()));
      });
    });
  });
}

/**
 * Upload files via SFTP: write to `.vpnmgr-tmp`, verify sha256, atomic `mv`.
 */
export function buildSftpUploadFn(): (
  args: SshConnArgs,
  files: SftpUploadFile[],
  sshExec: SshExecFn,
) => Promise<void> {
  return (args, files, sshExec) =>
    new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          conn.end();
        } catch {
          /* ignore */
        }
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => finish(new Error(`SFTP timed out after ${args.timeoutMs}ms`)), args.timeoutMs);

      conn.on("ready", () => {
        conn.sftp((err: Error | undefined, sftp: SftpSession) => {
          if (err) {
            finish(err);
            return;
          }

          (async () => {
            for (const file of files) {
              const body =
                typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content);
              const digest = sha256Hex(body);
              const dir = file.remotePath.replace(/\/[^/]+$/, "") || "/";
              const tmp = `${file.remotePath}.vpnmgr-tmp-${Date.now()}`;
              await mkdirP(sftp, dir);
              await writeFile(sftp, tmp, body);
              const verifyScript = `set -euo pipefail
got=$(sha256sum '${tmp}' | awk '{print $1}')
test "$got" = '${digest}'
mv -f '${tmp}' '${file.remotePath}'
`;
              const verify = await sshExec({
                host: args.host,
                port: args.port,
                user: args.user,
                password: args.password,
                remoteScript: verifyScript,
                timeoutMs: args.timeoutMs,
              });
              if (verify.code !== 0) {
                throw new Error(`verify/mv failed for ${file.remotePath}: ${verify.stderr}`);
              }
              if (file.owner) {
                await sshExec({
                  host: args.host,
                  port: args.port,
                  user: args.user,
                  password: args.password,
                  remoteScript: `chown '${file.owner.replace(/'/g, "'\\''")}' '${file.remotePath.replace(/'/g, "'\\''")}'`,
                  timeoutMs: args.timeoutMs,
                });
              }
              if (file.mode != null) {
                await sshExec({
                  host: args.host,
                  port: args.port,
                  user: args.user,
                  password: args.password,
                  remoteScript: `chmod ${file.mode!.toString(8)} '${file.remotePath.replace(/'/g, "'\\''")}'`,
                  timeoutMs: args.timeoutMs,
                });
              }
            }
            finish();
          })().catch((e) => finish(e instanceof Error ? e : new Error(String(e))));
        });
      });

      conn.on("error", (e: Error) => finish(e));
      conn.connect(
        buildSsh2ConnectOptions({
          host: args.host,
          port: args.port,
          username: args.user,
          password: args.password,
          knownHostsFile: args.knownHostsFile,
          readyTimeoutMs: Math.min(60_000, args.timeoutMs),
        }),
      );
    });
}