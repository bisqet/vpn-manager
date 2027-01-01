/**
 * Docker relay e2e: verify rendered host netheal check script is executable via shebang.
 * Relay images have no systemd; production uses systemd with /bin/bash ExecStart.
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderHostNethealCheckScript, renderHostNethealSystemdService } from "../../apps/server/src/vpn/hostNetheal";

async function localShebangSmoke(): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), "netheal-shebang-"));
  const scriptPath = join(work, "vpn-manager-netheal");
  const bin = join(work, "bin");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ifquery"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "ifquery"), 0o755);
  writeFileSync(scriptPath, renderHostNethealCheckScript());
  chmodSync(scriptPath, 0o755);
  const proc = Bun.spawn([scriptPath], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`local shebang exec failed code=${code}: ${err}`);
  }
}

async function dockerCheck(container: string): Promise<void> {
  const d = process.env.DOCKER ?? "docker";
  const script = renderHostNethealCheckScript();
  if (!script.startsWith("#!/bin/bash\n")) {
    throw new Error("check script missing bash shebang");
  }
  const remotePath = "/tmp/vpn-manager-netheal-e2e";
  const staging = join(tmpdir(), `netheal-e2e-${Date.now()}`);
  writeFileSync(staging, script);
  chmodSync(staging, 0o755);
  const cpProc = Bun.spawn([d, "cp", staging, `${container}:${remotePath}`], { stdout: "pipe", stderr: "pipe" });
  const cpCode = await cpProc.exited;
  if (cpCode !== 0) {
    const err = await new Response(cpProc.stderr).text();
    throw new Error(`docker cp check script: ${err}`);
  }
  const chmodProc = Bun.spawn([d, "exec", container, "chmod", "0755", remotePath], { stdout: "pipe", stderr: "pipe" });
  await chmodProc.exited;
  const runProc = Bun.spawn([d, "exec", container, remotePath], { stdout: "pipe", stderr: "pipe" });
  const runCode = await runProc.exited;
  if (runCode !== 0) {
    const err = await new Response(runProc.stderr).text();
    throw new Error(`docker direct exec check script failed code=${runCode}: ${err}`);
  }
  const systemdProbe = Bun.spawn(
    [d, "exec", container, "bash", "-c", "command -v systemctl >/dev/null && systemctl start vpn-manager-netheal.service 2>/dev/null; exit 0"],
    { stdout: "pipe", stderr: "pipe" },
  );
  await systemdProbe.exited;
}

async function main(): Promise<void> {
  const service = renderHostNethealSystemdService();
  if (!service.includes("ExecStart=/bin/bash ")) {
    throw new Error("systemd unit must ExecStart via /bin/bash");
  }
  await localShebangSmoke();
  await dockerCheck("relay-e2e-exit-1");
  console.log("host-netheal-docker-check: ok");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});