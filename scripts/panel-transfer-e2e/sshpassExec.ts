import { spawn } from "node:child_process";
import type { SshExecFn, SshExecArgs, SshExecResult } from "../../apps/server/src/vpn/sshExec";

function which(binary: string): string | null {
  const proc = Bun.spawnSync(["bash", "-lc", `command -v ${binary}`]);
  if (proc.exitCode !== 0) return null;
  return proc.stdout.toString().trim() || null;
}

export function requireSshpass(): string {
  const bin = which("sshpass");
  if (!bin) {
    throw new Error(
      "sshpass is required on the host for panel-transfer e2e (install the sshpass package)",
    );
  }
  return bin;
}

function runSshpass(
  sshpass: string,
  password: string,
  args: string[],
  timeoutMs: number,
): Promise<SshExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(sshpass, ["-e", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SSHPASS: password },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.stderr.on("data", (c) => (stderr += c.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`sshpass ssh timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** E2E SSH via sshpass + OpenSSH (real remote bash execution). */
function passwordFromSshExecArgs(args: SshExecArgs): string {
  if (args.credential.kind !== "password") {
    throw new Error("panel-transfer e2e sshpass expects a password SSH credential");
  }
  return args.credential.password;
}

export function buildSshExecUsingSshpass(sshpassBin = requireSshpass()): SshExecFn {
  return async (args: SshExecArgs): Promise<SshExecResult> => {
    const password = passwordFromSshExecArgs(args);
    const sshArgs = [
      "ssh",
      "-o",
      "BatchMode=no",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=8",
      "-p",
      String(args.port),
      `${args.user}@${args.host}`,
      "bash",
      "-s",
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(sshpassBin, ["-e", ...sshArgs], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, SSHPASS: password },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c.toString()));
      child.stderr.on("data", (c) => (stderr += c.toString()));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`SSH timed out after ${args.timeoutMs}ms`));
      }, args.timeoutMs);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.stdin.write(args.remoteScript);
      child.stdin.end();
    });
  };
}

export async function scpWithSshpass(opts: {
  host: string;
  port: number;
  user: string;
  password: string;
  localPath: string;
  remotePath: string;
  timeoutMs?: number;
}): Promise<void> {
  const sshpass = requireSshpass();
  const args = [
    "scp",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-P",
    String(opts.port),
    opts.localPath,
    `${opts.user}@${opts.host}:${opts.remotePath}`,
  ];
  const res = await runSshpass(sshpass, opts.password, args, opts.timeoutMs ?? 600_000);
  if (res.code !== 0) {
    throw new Error(res.stderr || res.stdout || "scp failed");
  }
}