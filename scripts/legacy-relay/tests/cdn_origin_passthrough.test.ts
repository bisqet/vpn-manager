import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const INSTALLER = join(ROOT, "install-cdn-origin-passthrough.sh");

function runRender(args: string[]) {
  return spawnSync("bash", [INSTALLER, "--render", ...args], {
    encoding: "utf8",
    env: { ...process.env, SYSTEMD_SOCKET_PROXYD: "/usr/lib/systemd/systemd-socket-proxyd" },
  });
}

describe("install-cdn-origin-passthrough.sh", () => {
  test("--render emits IPv4 socket and socket-proxyd service", () => {
    const r = runRender(["18443", "origin.example.test", "443", "vpn-cdn-origin-passthrough"]);
    expect(r.status).toBe(0);
    const out = r.stdout;
    expect(out).toContain("ListenStream=0.0.0.0:18443");
    expect(out).toContain(
      "ExecStart=/usr/lib/systemd/systemd-socket-proxyd --connections-max=4096 origin.example.test:443",
    );
    expect(out).toContain("DynamicUser=yes");
    expect(out).toContain("LimitNOFILE=1048576");
    expect(out).not.toContain("IPV6Only");
    expect(out).not.toContain("Documentation=");
  });

  test("rejects invalid listen port", () => {
    const r = runRender(["99999", "origin.example.test", "443"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/invalid listen port/);
  });

  test("rejects invalid upstream port", () => {
    const r = runRender(["8443", "origin.example.test", "0"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/invalid upstream port/);
  });
});