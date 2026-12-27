#!/usr/bin/env bun
/**
 * Run one SSH session from stdin JSON: { host, port, user, password, script, timeoutMs? }.
 * Used on the new primary to reach 127.0.0.1:<tunnel local_port> without sshpass.
 */
import { readFileSync } from "node:fs";
import { buildSshExecUsingSpawn } from "../src/vpn/sshExec";

type TunnelSshStdin = {
  host?: string;
  port: number;
  user: string;
  password: string;
  script: string;
  timeoutMs?: number;
};

const raw = readFileSync(0, "utf8");
const input = JSON.parse(raw) as TunnelSshStdin;
const exec = buildSshExecUsingSpawn();
const result = await exec({
  host: input.host ?? "127.0.0.1",
  port: input.port,
  user: input.user,
  password: input.password,
  remoteScript: input.script,
  timeoutMs: input.timeoutMs ?? 60_000,
});
process.stdout.write(JSON.stringify(result));
process.exit(result.code === 0 ? 0 : 1);