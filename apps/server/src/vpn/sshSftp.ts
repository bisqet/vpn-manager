// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { Client } from "ssh2";
import { createHash } from "node:crypto";
import { buildSsh2ConnectOptions } from "./ssh2ConnectOptions";
import type { DecodedSshCredential } from "./sshCredential";
import type { SshExecFn } from "./sshExec";

export type SshConnArgs = {
  host: string;
  port: number;
  user: string;
  credential: DecodedSshCredential;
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

function writeFile(sftp: SftpSession, path: string, buf: Buffer, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const openFlags = "w";
    const attrs = { mode };
    const opener = sftp as SftpSession & {
      open: (
        path: string,
        flags: string,
        attrs: { mode: number },
        cb: (err: Error | undefined, handle: Buffer) => void,
      ) => void;
    };
    opener.open(path, openFlags, attrs, (err, handle) => {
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

async function sshExecChecked(
  sshExec: SshExecFn,
  args: Parameters<SshExecFn>[0],
  label: string,
): Promise<void> {
  const res = await sshExec(args);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim() || `exit code ${res.code}`;
    throw new Error(`${label}: ${detail}`);
  }
}

/**
 * Upload files via SFTP: write to `.vpnmgr-tmp`, verify sha256, atomic `mv`.
 */
export type SftpUploadOpts = {
  /** Run per-file verify/mv SSH scripts in parallel after all SFTP writes complete. */
  parallelVerify?: boolean;
};

export function buildSftpUploadFn(): (
  args: SshConnArgs,
  files: SftpUploadFile[],
  sshExec: SshExecFn,
  uploadOpts?: SftpUploadOpts,
) => Promise<void> {
  return (args, files, sshExec, uploadOpts) =>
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
            const pendingVerify: {
              remotePath: string;
              verifyScript: string;
            }[] = [];
            for (const file of files) {
              const body =
                typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content);
              const digest = sha256Hex(body);
              const dir = file.remotePath.replace(/\/[^/]+$/, "") || "/";
              const tmp = `${file.remotePath}.vpnmgr-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
              const finalMode = file.mode ?? 0o600;
              const remoteQ = file.remotePath.replace(/'/g, "'\\''");
              const tmpQ = tmp.replace(/'/g, "'\\''");
              await mkdirP(sftp, dir);
              await writeFile(sftp, tmp, body, finalMode);
              const ownerLine = file.owner
                ? `chown '${file.owner.replace(/'/g, "'\\''")}' '${tmpQ}'\n`
                : "";
              const verifyScript = `set -euo pipefail
trap 'rm -f '${tmpQ}'' ERR
got=$(sha256sum '${tmpQ}' | awk '{print $1}')
test "$got" = '${digest}'
${ownerLine}chmod ${finalMode.toString(8)} '${tmpQ}'
mv -f '${tmpQ}' '${remoteQ}'
`;
              if (uploadOpts?.parallelVerify) {
                pendingVerify.push({ remotePath: file.remotePath, verifyScript });
              } else {
                await sshExecChecked(
                  sshExec,
                  {
                    host: args.host,
                    port: args.port,
                    user: args.user,
                    credential: args.credential,
                    remoteScript: verifyScript,
                    timeoutMs: args.timeoutMs,
                  },
                  `verify/mv for ${file.remotePath}`,
                );
              }
            }
            if (uploadOpts?.parallelVerify && pendingVerify.length > 0) {
              await Promise.all(
                pendingVerify.map(({ remotePath, verifyScript }) =>
                  sshExecChecked(
                    sshExec,
                    {
                      host: args.host,
                      port: args.port,
                      user: args.user,
                      credential: args.credential,
                      remoteScript: verifyScript,
                      timeoutMs: args.timeoutMs,
                    },
                    `verify/mv for ${remotePath}`,
                  ),
                ),
              );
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
          credential: args.credential,
          knownHostsFile: args.knownHostsFile,
          readyTimeoutMs: Math.min(60_000, args.timeoutMs),
        }),
      );
    });
}