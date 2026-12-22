import type { SshExecArgs } from "./sshExec";

export type ExecStreamLike = {
  on: (event: string, cb: (...args: unknown[]) => void) => ExecStreamLike;
  stderr: { on: (event: string, cb: (...args: unknown[]) => void) => unknown };
  write: (data: string) => void;
  end: () => void;
};

function captureLimit(args: Pick<SshExecArgs, "stdoutLimit">): number | null {
  if (args.stdoutLimit === 0) return null;
  return args.stdoutLimit ?? 16_384;
}

function finalizeCapture(s: string, limit: number | null, stream: "stdout" | "stderr"): string {
  if (limit === null) return s;
  if (s.length <= limit) return s;
  throw new Error(
    `SSH ${stream} exceeded capture limit (${limit} bytes); raise stdoutLimit or use SFTP for large payloads`,
  );
}

/**
 * Collect stdout/stderr and exit code from an ssh2 exec stream.
 * Resolves only after the stream closes and both stdout/stderr have ended
 * (never on early {@code exit} before all data is read).
 */
export function collectSshExecStreamOutput(
  stream: ExecStreamLike,
  args: Pick<SshExecArgs, "stdoutLimit">,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    let stdoutEnded = false;
    let stderrEnded = false;
    let streamClosed = false;
    let settled = false;
    let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const exitGraceMs = 3_000;

    const finish = (err?: Error) => {
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else {
        try {
          const limit = captureLimit(args);
          resolve({
            code: exitCode ?? 0,
            stdout: finalizeCapture(stdout, limit, "stdout"),
            stderr: finalizeCapture(stderr, limit, "stderr"),
          });
        } catch (captureErr) {
          reject(captureErr);
        }
      }
    };

    const tryResolve = () => {
      if (settled) return;
      if (exitCode === null || !stdoutEnded || !stderrEnded || !streamClosed) return;
      finish();
    };

    stream.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString();
    });
    stream.stderr.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString();
    });

    stream.on("end", () => {
      stdoutEnded = true;
      tryResolve();
    });
    stream.stderr.on("end", () => {
      stderrEnded = true;
      tryResolve();
    });

    stream.on("exit", (code: number | null | undefined, signal?: string) => {
      if (typeof code === "number" && code >= 0) exitCode = code;
      else if (typeof signal === "string" && signal.length > 0) exitCode = 1;
      else exitCode = 0;
      if (!exitGraceTimer) {
        exitGraceTimer = setTimeout(() => {
          stdoutEnded = true;
          stderrEnded = true;
          streamClosed = true;
          tryResolve();
        }, exitGraceMs);
      }
      tryResolve();
    });

    stream.on("close", () => {
      streamClosed = true;
      tryResolve();
    });

    stream.on("error", (streamErr: Error) => {
      finish(streamErr);
    });
  });
}