import { spawn } from "node:child_process";
import type { SshExecFn } from "../../apps/server/src/vpn/sshExec";

const ENTRY_HOST = "172.30.0.10";
const EXIT_HOST = "172.30.0.20";

function containerForHost(host: string): string {
  if (host === ENTRY_HOST) return "relay-e2e-entry-1";
  if (host === EXIT_HOST) return "relay-e2e-exit-1";
  throw new Error(`unknown relay e2e host ${host}`);
}

function run(
  docker: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.stderr.on("data", (c) => (stderr += c.toString()));
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`docker exec timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/** CI harness SSH: executes bash on relay containers via docker exec (same network as 172.30.0.x). */
export function buildDockerRelaySshExec(docker = "docker"): SshExecFn {
  return async (args) => {
    const container = containerForHost(args.host);
    const res = await run(
      docker,
      ["exec", container, "bash", "-lc", args.remoteScript],
      args.timeoutMs,
    );
    return res;
  };
}