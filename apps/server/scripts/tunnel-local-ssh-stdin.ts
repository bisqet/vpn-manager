#!/usr/bin/env bun
/**
 * Run one SSH session from stdin JSON: { host, port, user, password, script, timeoutMs? }.
 * Used on the new primary to reach 127.0.0.1:<tunnel local_port> without sshpass.
 * Always exits 0 and prints a JSON SshExecResult on stdout.
 */
import { readFileSync } from "node:fs";
import type { SshExecResult } from "../src/vpn/sshExec";
import { decodeSshCredential } from "../src/vpn/sshCredential";
import { buildSshExecUsingSpawn } from "../src/vpn/sshExec";

type TunnelSshStdin = {
  host?: string;
  port: number;
  user: string;
  password: string;
  script: string;
  timeoutMs?: number;
};

let result: SshExecResult;
try {
  const raw = readFileSync(0, "utf8");
  const input = JSON.parse(raw) as TunnelSshStdin;
  const exec = buildSshExecUsingSpawn();
  result = await exec({
    host: input.host ?? "127.0.0.1",
    port: input.port,
    user: input.user,
    credential: decodeSshCredential(input.password),
    remoteScript: input.script,
    timeoutMs: input.timeoutMs ?? 60_000,
  });
} catch (e) {
  result = {
    code: 1,
    stdout: "",
    stderr: e instanceof Error ? e.message : String(e),
  };
}
process.stdout.write(JSON.stringify(result));
process.exit(0);